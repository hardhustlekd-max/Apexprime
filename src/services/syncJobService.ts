import { db } from '../core/db.js';
import { leaguePerformanceDb } from '../core/leaguePerformanceDb.js';
import { predictionsDb } from '../core/predictionsDb.js';
import {
  checkpointSqliteWal,
  getAutoOptimizeDbEnabled,
  getDatabaseStorageReport,
  isSqliteEnabled,
  runSqliteStorageMaintenance,
} from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { flashscoreScraperService } from './flashscoreScraperService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { ServerEngine } from '../core/serverEngine.js';
import { fixturesWorkerService } from './fixturesWorkerService.js';
import { loggerService } from './loggerService.js';
import { cleanFixtureId, Fixture } from '../core/types.js';
import { getRelativeDateStr, isMatchStarted } from '../core/dateUtils.js';
import { isSimulationLeague } from '../core/leagueMapper.js';
import { LiveScore } from '../providers/types.js';
import { getRuntimeMemoryStats, runtimeConstraints } from '../core/runtimeProfile.js';
import { invalidatePublicPerformanceCache } from './publicMetricsService.js';
import { completenessService } from '../core/completenessService.js';
import { hydrationWorkerService } from './hydrationWorkerService.js';
import { getLeaguePopularityScore } from '../core/leaguePriority.js';

export async function collectEngineStatsSummary() {
  const baseStats = db.getStatsSummary();
  const rawFeedsCount = db.getRawFeedsCount();
  const upcomingDbCount = db.getUpcomingFixturesCount();
  const totalPredCount = await predictionsDb.countAsync('all');
  const upcomingPredCount = await predictionsDb.countAsync('upcoming');
  const histPredCount = predictionsDb.countHistoricalPredictions();

  const completeness = completenessService.getCachedOrComputeSummary().report;
  const hydration = hydrationWorkerService.getStatus();

  return {
    ...baseStats,
    rawFeedsCount,
    upcomingCount: upcomingDbCount > 0 ? upcomingDbCount : upcomingPredCount,
    predictionsCount: totalPredCount,
    upcomingPredictionsCount: upcomingPredCount,
    historicalCount: histPredCount,
    historicalPredictionsCount: histPredCount,
    totalMatches: Math.max(baseStats.totalMatches, histPredCount),
    completeness,
    hydration,
  };
}

function attachPredictionsToLiveScores(liveScores: LiveScore[]): Fixture[] {
  if (!liveScores || liveScores.length === 0) return [];
  const filteredScores = liveScores.filter(
    (s) => !isSimulationLeague(s.league, s.leagueName, undefined, undefined, undefined, s.homeTeam, s.awayTeam)
  );
  if (filteredScores.length === 0) return [];
  const todayStr = getRelativeDateStr(0);
  const predMap = predictionsDb.findPredictionsForLiveMatches(
    filteredScores.map((s) => ({
      fixtureId: s.fixtureId,
      homeTeam: s.homeTeam,
      awayTeam: s.awayTeam,
      matchDate: todayStr,
    }))
  );

  return filteredScores.map((s) => {
    const cleanId = cleanFixtureId(s.fixtureId);
    const stored = predMap.get(s.fixtureId) || (cleanId ? predMap.get(cleanId) : undefined);

    const lf: Fixture = {
      id: s.fixtureId.startsWith('fs_') || s.fixtureId.startsWith('mb_') ? s.fixtureId : `fs_${s.fixtureId}`,
      providerId: stored?.providerId || 'FLASHSCORE',
      league: stored?.league || s.league || 'ALL',
      leagueName: stored?.leagueName || s.leagueName || 'Live In-Play',
      matchDate: stored?.matchDate || todayStr,
      kickOffTime: s.status === 'FINISHED' ? 'FT' : s.minute ? `${s.minute}'` : 'Live',
      homeTeam: s.homeTeam || stored?.homeTeam || '',
      awayTeam: s.awayTeam || stored?.awayTeam || '',
      status: s.status === 'FINISHED' ? ('FINISHED' as const) : ('LIVE' as const),
      minute: s.minute,
      score: { home: s.homeScore, away: s.awayScore },
    };

    if (stored && stored.prediction) {
      return {
        ...lf,
        prediction: stored.prediction,
        markets: stored.markets,
        mostLikelyOutcome: stored.mostLikelyOutcome,
        marketOdds: stored.marketOdds,
      };
    }
    return lf;
  });
}

function getUnstartedUpcomingFixturesForPrediction(): Fixture[] {
  let upcoming = db.getUpcomingFixturesForPrediction();
  if (!upcoming || upcoming.length === 0) {
    const allPreds = predictionsDb.getPredictions({ state: 'all', skipSort: true });
    upcoming = allPreds.filter(
      (f) =>
        f.status === 'SCHEDULED' ||
        f.status === 'TIMED' ||
        (f.status as string) === 'UPCOMING' ||
        (!f.status && f.status !== 'FINISHED' && f.status !== 'LIVE')
    );
  }
  return upcoming.filter((f) => !isMatchStarted(f));
}

export interface SyncJobState {
  id: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  progress: number; // 0 to 100
  currentStep: string;
  stepIndex: number;
  totalSteps: number;
  matchesCount: number;
  skippedCount?: number;
  upcomingCount: number;
  predictionsCount: number;
  historicalPredictionsCount: number;
  livePredictionsCount: number;
  message?: string;
  error?: string;
  stats?: any;
  startTime: number;
  lastUpdatedAt: number;
  endTime?: number;
  timedOut?: boolean;
  jobType?: 'FULL' | 'PREDICTIONS';
  resumedAt?: number;
  connectionLost?: boolean;
  offline?: boolean;
  reconnectAttempt?: number;
  connectionStatusMessage?: string;
}

const FULL_SYNC_MAX_DURATION_MS = 20 * 60 * 1000; // 20 minutes hard cap to accommodate full multi-league global syncs
const PREDICTION_JOB_MAX_DURATION_MS = 15 * 60 * 1000; // 15 minutes hard cap for huge fixture lists
const JOB_INACTIVITY_TIMEOUT_MS = 120 * 1000; // 120s without heartbeat/progress = stalled
const COMPLETED_JOB_RETENTION_MS = runtimeConstraints.isLowMemoryMode ? 10 * 60 * 1000 : 30 * 60 * 1000;
const WATCHDOG_INTERVAL_MS = 5000;
const DB_PERSIST_HEARTBEAT_THROTTLE_MS = 2000;

export class SyncJobService {
  private jobs: Map<string, SyncJobState> = new Map();
  private abortControllers: Map<string, AbortController> = new Map();
  private lastDbPersistAt: Map<string, number> = new Map();
  private lastDbPersistedStep: Map<string, string> = new Map();
  private bootRecoveryChecked = false;
  private maxStoredJobs = runtimeConstraints.isLowMemoryMode ? 8 : 15;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    hydrationWorkerService.setPauseCheck(() => Boolean(this.getActiveJob()));
  }

  private persistJobState(
    job: SyncJobState,
    force = false,
    options?: Record<string, any>
  ): void {
    if (!isSqliteEnabled() || !job?.id) return;
    const now = Date.now();
    const isTerminal =
      job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED';
    const lastAt = this.lastDbPersistAt.get(job.id) || 0;
    const lastStep = this.lastDbPersistedStep.get(job.id) || '';
    const stepKey = `${job.status}:${job.stepIndex}:${job.currentStep}`;

    if (
      !force &&
      !isTerminal &&
      stepKey === lastStep &&
      now - lastAt < DB_PERSIST_HEARTBEAT_THROTTLE_MS
    ) {
      return;
    }

    this.lastDbPersistAt.set(job.id, now);
    this.lastDbPersistedStep.set(job.id, stepKey);
    db.upsertSyncJob({
      ...job,
      options,
    });
  }

  public resumeInterruptedJobsOnBoot(): number {
    if (this.bootRecoveryChecked || !isSqliteEnabled()) return 0;
    this.bootRecoveryChecked = true;

    try {
      db.pruneOldSyncJobs(24 * 60 * 60 * 1000);
      const interrupted = db.getInterruptedSyncJobs();
      if (interrupted.length === 0) return 0;

      const now = Date.now();
      let resumedCount = 0;

      for (const saved of interrupted) {
        if (this.jobs.has(saved.id)) continue;

        const maxDuration =
          saved.jobType === 'PREDICTIONS'
            ? PREDICTION_JOB_MAX_DURATION_MS
            : FULL_SYNC_MAX_DURATION_MS;

        if (now - saved.startTime > maxDuration) {
          const failedJob: SyncJobState = {
            ...saved,
            status: 'FAILED',
            timedOut: true,
            error: 'Background job expired while server was offline.',
            currentStep: 'Failed (Expired During Restart)',
            endTime: now,
            lastUpdatedAt: now,
          };
          db.upsertSyncJob(failedJob);
          continue;
        }

        if (resumedCount > 0 || this.getActiveJobUnsafe()) {
          const supersededJob: SyncJobState = {
            ...saved,
            status: 'FAILED',
            error: 'Superseded by another active background job after server restart.',
            currentStep: 'Failed (Interrupted)',
            endTime: now,
            lastUpdatedAt: now,
          };
          db.upsertSyncJob(supersededJob);
          continue;
        }

        if (saved.jobType === 'FULL' && !isScrapingEnabled()) {
          const pausedJob: SyncJobState = {
            ...saved,
            status: 'FAILED',
            error: 'Full Data Sync was interrupted by server restart while Load Data scraping was off.',
            currentStep: 'Failed (Interrupted by Restart)',
            endTime: now,
            lastUpdatedAt: now,
          };
          db.upsertSyncJob(pausedJob);
          continue;
        }

        const resumedJob: SyncJobState = {
          ...saved,
          status: 'RUNNING',
          resumedAt: now,
          lastUpdatedAt: now,
          currentStep:
            saved.jobType === 'PREDICTIONS'
              ? 'Server reconnected — resuming Calculate Predictions...'
              : 'Server reconnected — resuming Full Data Sync...',
        };

        this.jobs.set(resumedJob.id, resumedJob);
        this.abortControllers.set(resumedJob.id, new AbortController());
        this.startWatchdog();
        this.persistJobState(resumedJob, true);
        resumedCount++;

        loggerService.addLog({
          level: 'INFO',
          category: resumedJob.jobType === 'PREDICTIONS' ? 'PREDICTION' : 'DATABASE',
          source: 'SyncJobService',
          message: `Auto-resuming interrupted ${resumedJob.jobType === 'PREDICTIONS' ? 'Calculate Predictions' : 'Full Data Sync'} job ${resumedJob.id} after server reconnect`,
        });

        setTimeout(() => {
          if (resumedJob.jobType === 'PREDICTIONS') {
            this.executePredictionJob(resumedJob.id, { resetData: false }).catch((err) => {
              console.error(`[SyncJobService] Uncaught error resuming prediction job ${resumedJob.id}:`, err);
            });
          } else {
            // Never wipe already-persisted data when resuming an interrupted Full Data Sync
            this.executeJob(resumedJob.id, { resetDatabase: false, resetRawFeeds: false }).catch((err) => {
              console.error(`[SyncJobService] Uncaught error resuming sync job ${resumedJob.id}:`, err);
            });
          }
        }, 50);
      }

      return resumedCount;
    } catch (err: any) {
      console.warn('[SyncJobService] Boot recovery notice:', err?.message || err);
      return 0;
    }
  }

  private getActiveJobUnsafe(): SyncJobState | null {
    for (const job of this.jobs.values()) {
      if (job.status === 'RUNNING' || job.status === 'PENDING') {
        return job;
      }
    }
    return null;
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      this.reapStaleJobs();
    }, WATCHDOG_INTERVAL_MS);
    if (typeof (this.watchdogTimer as any)?.unref === 'function') {
      (this.watchdogTimer as any).unref();
    }
  }

  private stopWatchdogIfEmpty(): void {
    if (this.jobs.size === 0 && this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private getMaxDurationMs(job: SyncJobState): number {
    return job.jobType === 'PREDICTIONS' ? PREDICTION_JOB_MAX_DURATION_MS : FULL_SYNC_MAX_DURATION_MS;
  }

  private failStaleJob(job: SyncJobState, reason: string): void {
    const now = Date.now();
    job.status = 'FAILED';
    job.timedOut = true;
    job.error = reason;
    job.currentStep = 'Failed (Timed Out)';
    job.endTime = now;
    job.lastUpdatedAt = now;

    const controller = this.abortControllers.get(job.id);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
    this.abortControllers.delete(job.id);
    this.persistJobState(job, true);

    loggerService.addLog({
      level: 'ERROR',
      category: job.jobType === 'PREDICTIONS' ? 'PREDICTION' : 'DATABASE',
      source: 'SyncJobWatchdog',
      message: `Background ${job.jobType === 'PREDICTIONS' ? 'Calculate Predictions' : 'Full Data Sync'} job ${job.id} automatically terminated: ${reason}`,
      details: {
        jobId: job.id,
        jobType: job.jobType,
        progress: job.progress,
        stepIndex: job.stepIndex,
        elapsedMs: now - job.startTime,
      },
    });
  }

  public reapStaleJobs(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'RUNNING' || job.status === 'PENDING') {
        const maxDuration = this.getMaxDurationMs(job);
        const lastTouch = job.lastUpdatedAt || job.startTime;
        if (now - job.startTime > maxDuration) {
          this.failStaleJob(
            job,
            `Job exceeded maximum runtime limit (${Math.round(maxDuration / 1000)}s)`
          );
        } else if (now - lastTouch > JOB_INACTIVITY_TIMEOUT_MS) {
          this.failStaleJob(
            job,
            `Job stalled with no progress update for ${Math.round((now - lastTouch) / 1000)}s`
          );
        }
      } else if (job.endTime && now - job.endTime > COMPLETED_JOB_RETENTION_MS) {
        this.jobs.delete(id);
        this.abortControllers.delete(id);
        this.lastDbPersistAt.delete(id);
        this.lastDbPersistedStep.delete(id);
      }
    }
    this.stopWatchdogIfEmpty();
  }

  public trimCompletedJobs(keepRecent = 1): void {
    const completed: Array<[string, number]> = [];
    for (const [id, job] of this.jobs.entries()) {
      if (job.status !== 'RUNNING' && job.status !== 'PENDING') {
        completed.push([id, job.endTime || job.lastUpdatedAt || job.startTime || 0]);
      }
    }
    completed.sort((a, b) => b[1] - a[1]);
    for (let i = keepRecent; i < completed.length; i++) {
      const id = completed[i][0];
      this.jobs.delete(id);
      this.abortControllers.delete(id);
      this.lastDbPersistAt.delete(id);
      this.lastDbPersistedStep.delete(id);
    }
    this.stopWatchdogIfEmpty();
  }

  public getJob(jobId: string): SyncJobState | null {
    if (!this.bootRecoveryChecked && isSqliteEnabled()) {
      this.resumeInterruptedJobsOnBoot();
    }
    this.reapStaleJobs();
    const inMemory = this.jobs.get(jobId);
    if (inMemory) return inMemory;

    if (isSqliteEnabled()) {
      const persisted = db.getSyncJobById(jobId);
      if (persisted) {
        if (persisted.status === 'RUNNING' || persisted.status === 'PENDING') {
          const now = Date.now();
          const deadJob: SyncJobState = {
            ...persisted,
            status: 'FAILED',
            error: 'Background job was interrupted before completion.',
            currentStep: 'Failed (Interrupted)',
            endTime: now,
            lastUpdatedAt: now,
          };
          db.upsertSyncJob(deadJob);
          return deadJob;
        }
        return persisted;
      }
    }
    return null;
  }

  public getActiveJob(): SyncJobState | null {
    if (!this.bootRecoveryChecked && isSqliteEnabled()) {
      this.resumeInterruptedJobsOnBoot();
    }
    this.reapStaleJobs();
    return this.getActiveJobUnsafe();
  }

  public cancelJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || (job.status !== 'RUNNING' && job.status !== 'PENDING')) {
      if (isSqliteEnabled()) {
        const persisted = db.getSyncJobById(jobId);
        if (persisted && (persisted.status === 'RUNNING' || persisted.status === 'PENDING')) {
          const now = Date.now();
          db.upsertSyncJob({
            ...persisted,
            status: 'CANCELLED',
            currentStep: 'Job cancelled by user',
            error: 'Cancelled by user',
            endTime: now,
            lastUpdatedAt: now,
          });
          return true;
        }
      }
      return false;
    }
    const now = Date.now();
    job.status = 'CANCELLED';
    job.currentStep = 'Job cancelled by user';
    job.error = 'Cancelled by user';
    job.endTime = now;
    job.lastUpdatedAt = now;

    const controller = this.abortControllers.get(jobId);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error('Job cancelled by user'));
    }
    this.abortControllers.delete(jobId);
    this.persistJobState(job, true);

    loggerService.addLog({
      level: 'WARN',
      category: job.jobType === 'PREDICTIONS' ? 'PREDICTION' : 'DATABASE',
      source: 'SyncJobService',
      message: `${job.jobType === 'PREDICTIONS' ? 'Prediction' : 'Sync'} job ${jobId} was cancelled by user`,
    });
    return true;
  }

  public cancelAllActiveJobs(): number {
    let cancelled = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'RUNNING' || job.status === 'PENDING') {
        if (this.cancelJob(id)) cancelled++;
      }
    }
    this.jobs.clear();
    this.abortControllers.clear();
    this.lastDbPersistAt.clear();
    this.lastDbPersistedStep.clear();
    db.clearSyncJobs();
    this.stopWatchdogIfEmpty();
    return cancelled;
  }

  public startJob(options?: { resetDatabase?: boolean; resetRawFeeds?: boolean }): SyncJobState {
    if (!isSqliteEnabled() || !isScrapingEnabled()) {
      throw new Error('Load Data is switched off. Enable Load Data manually before starting Full Data Sync.');
    }
    const opts = { resetDatabase: false, resetRawFeeds: false, ...options };
    const existing = this.getActiveJob();
    if (existing) {
      if (existing.jobType === 'FULL') {
        return existing;
      }
      throw new Error(`Another background process (${existing.jobType}) is currently running. Wait for completion or cancel it first.`);
    }

    const now = Date.now();
    const jobId = `sync_${now}_${Math.random().toString(36).substring(2, 7)}`;
    const job: SyncJobState = {
      id: jobId,
      status: 'RUNNING',
      progress: 5,
      currentStep: 'Initializing Full Data Sync worker...',
      stepIndex: 1,
      totalSteps: 8,
      matchesCount: 0,
      upcomingCount: 0,
      predictionsCount: 0,
      historicalPredictionsCount: 0,
      livePredictionsCount: 0,
      jobType: 'FULL',
      startTime: now,
      lastUpdatedAt: now,
    };

    this.jobs.set(jobId, job);
    this.abortControllers.set(jobId, new AbortController());
    this.cleanOldJobs();
    this.startWatchdog();
    this.persistJobState(job, true, opts);

    // Detach execution so HTTP response returns immediately (202 Accepted)
    setTimeout(() => {
      this.executeJob(jobId, opts).catch((err) => {
        console.error(`[SyncJobService] Uncaught error in job ${jobId}:`, err);
      });
    }, 10);

    return job;
  }

  public startPredictionJob(options?: { resetData?: boolean }): SyncJobState {
    if (!isSqliteEnabled()) {
      throw new Error('SQLite database is switched off. Enable SQLite DB manually before calculating predictions.');
    }
    const existing = this.getActiveJob();
    if (existing) {
      if (existing.jobType === 'PREDICTIONS') {
        return existing;
      }
      throw new Error(`Another background process (${existing.jobType}) is currently running. Wait for completion or cancel it first.`);
    }

    const opts = { resetData: Boolean(options?.resetData) };
    const now = Date.now();
    const jobId = `pred_${now}_${Math.random().toString(36).substring(2, 7)}`;
    const job: SyncJobState = {
      id: jobId,
      status: 'RUNNING',
      progress: 5,
      currentStep: opts.resetData
        ? 'Resetting existing prediction data and querying upcoming fixtures...'
        : 'Querying upcoming fixtures from SQLite database...',
      stepIndex: 1,
      totalSteps: 3,
      matchesCount: 0,
      skippedCount: 0,
      upcomingCount: 0,
      predictionsCount: 0,
      historicalPredictionsCount: 0,
      livePredictionsCount: 0,
      jobType: 'PREDICTIONS',
      startTime: now,
      lastUpdatedAt: now,
    };

    this.jobs.set(jobId, job);
    this.abortControllers.set(jobId, new AbortController());
    this.cleanOldJobs();
    this.startWatchdog();
    this.persistJobState(job, true, opts);

    setTimeout(() => {
      this.executePredictionJob(jobId, opts).catch((err) => {
        console.error(`[SyncJobService] Uncaught error in prediction job ${jobId}:`, err);
      });
    }, 10);

    return job;
  }

  private cleanOldJobs(): void {
    this.reapStaleJobs();
    if (this.jobs.size > this.maxStoredJobs) {
      const keys = Array.from(this.jobs.keys());
      for (const k of keys) {
        if (this.jobs.size <= this.maxStoredJobs) break;
        const j = this.jobs.get(k);
        if (j && j.status !== 'RUNNING' && j.status !== 'PENDING') {
          this.jobs.delete(k);
          this.abortControllers.delete(k);
          this.lastDbPersistAt.delete(k);
          this.lastDbPersistedStep.delete(k);
        }
      }
    }
  }

  private updateProgress(jobId: string, partial: Partial<SyncJobState>): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'CANCELLED' || job.status === 'FAILED') return;
    const prevProgress = job.progress;
    const prevStatus = job.status;
    const prevStep = job.stepIndex;
    Object.assign(job, partial, { lastUpdatedAt: Date.now() });
    const force =
      job.status !== prevStatus ||
      job.stepIndex !== prevStep ||
      Math.abs(job.progress - prevProgress) >= 3;
    this.persistJobState(job, force);
  }

  private touchHeartbeat(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'RUNNING') return;
    job.lastUpdatedAt = Date.now();
    this.persistJobState(job, false);
  }

  private isTerminated(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    const controller = this.abortControllers.get(jobId);
    const gateBlocked =
      !isSqliteEnabled() || (job?.jobType === 'FULL' && !isScrapingEnabled());
    return (
      gateBlocked ||
      !job ||
      job.status === 'CANCELLED' ||
      job.status === 'FAILED' ||
      Boolean(controller?.signal.aborted)
    );
  }

  private async runStepWithTimeout<T>(
    jobId: string,
    stepName: string,
    timeoutMs: number,
    task: () => Promise<T>
  ): Promise<T> {
    if (this.isTerminated(jobId)) {
      throw new Error(`Job ${jobId} was aborted before ${stepName}`);
    }

    const controller = this.abortControllers.get(jobId);
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let heartbeatHandle: ReturnType<typeof setInterval> | null = null;
    let onAbortHandler: (() => void) | null = null;

    // Keep inactivity heartbeat alive while waiting on an explicitly bounded step
    heartbeatHandle = setInterval(() => {
      this.touchHeartbeat(jobId);
    }, 10000);
    if (typeof (heartbeatHandle as any)?.unref === 'function') {
      (heartbeatHandle as any).unref();
    }

    try {
      return await new Promise<T>((resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(`${stepName} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);

        if (controller) {
          onAbortHandler = () => {
            reject(new Error(`Job aborted during ${stepName}`));
          };
          if (controller.signal.aborted) {
            onAbortHandler();
            return;
          }
          controller.signal.addEventListener('abort', onAbortHandler, { once: true });
        }

        task().then(resolve, reject);
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (heartbeatHandle) clearInterval(heartbeatHandle);
      if (controller && onAbortHandler) {
        controller.signal.removeEventListener('abort', onAbortHandler);
      }
    }
  }

  private async executeJob(
    jobId: string,
    options: { resetDatabase: boolean; resetRawFeeds: boolean }
  ): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'SyncJobService',
      message: `Initiating async Full Data Sync job ${jobId} (scraping historical, upcoming fixtures, H2H, odds, and live scores)`,
    });

    try {
      // Step 1: Purge databases, raw feeds, and in-memory caches to zero
      if (options.resetDatabase || options.resetRawFeeds) {
        this.updateProgress(jobId, {
          progress: 5,
          stepIndex: 1,
          totalSteps: 8,
          currentStep: 'Purging database tables, raw feeds, and clearing all cached data to zero...',
        });
        await this.runStepWithTimeout(jobId, 'Database purge', 25_000, async () => {
          await db.clearAllData(options.resetRawFeeds ?? true, 'fullsync');
          await predictionsDb.clearAll('fullsync');
          flashscoreScraperService.clearCaches();
        });
      }

      if (this.isTerminated(jobId)) return;

      // Step 2: Reconcile stale matches and verify databases
      this.updateProgress(jobId, {
        progress: 12,
        stepIndex: 2,
        totalSteps: 8,
        currentStep: 'Verifying clean database state and reconciling match records...',
      });
      await this.runStepWithTimeout(jobId, 'Stale match reconciliation', 25_000, () =>
        predictionsDb.reconcileStaleMatches()
      );

      if (this.isTerminated(jobId)) return;

      // Step 3: Scrape historical matches from feeds and tournament pages (non-fatal on partial timeouts)
      this.updateProgress(jobId, {
        progress: 24,
        stepIndex: 3,
        totalSteps: 8,
        currentStep: 'Scraping historical match results and multi-year tournament feeds...',
      });

      let syncRes = { success: true, matchesCount: 0, message: '' };
      try {
        syncRes = await this.runStepWithTimeout(
          jobId,
          'Historical archive sync',
          180_000,
          () =>
            flashscoreScraperService.syncHistoricalData(7, false, {
              skipUpcomingRefresh: true,
              skipStandings: true,
              shouldStop: () => this.isTerminated(jobId),
            })
        );
      } catch (histErr: any) {
        if (this.isTerminated(jobId)) return;
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'SyncJobService',
          message: `Step 3 historical sync notice: ${histErr?.message || histErr}. Continuing to upcoming fixtures...`,
        });
        const currentHist = db.getAllHistoricalMatches(5000);
        syncRes = {
          success: true,
          matchesCount: currentHist.length,
          message: `Loaded ${currentHist.length} historical matches from database.`,
        };
      }

      if (this.isTerminated(jobId)) return;

      // Step 4: Scrape ALL available upcoming fixtures exclusively from Melbet (manual Full Sync only)
      this.updateProgress(jobId, {
        progress: 40,
        stepIndex: 4,
        totalSteps: 8,
        matchesCount: syncRes.matchesCount,
        currentStep: 'Scraping all available upcoming fixtures across Melbet football championships...',
      });
      const upcoming = await this.runStepWithTimeout(
        jobId,
        'Upcoming fixtures scrape',
        300_000,
        async () => {
          await melbetOddsService
            .getActiveMelbetLeagues({
              forceRefresh: true,
              signal: this.abortControllers.get(jobId)?.signal,
            })
            .catch(() => []);
          const [melbetFixtures] = await Promise.all([
            melbetOddsService.scrapeUpcomingFixtures({
              forceRefresh: true,
              manualFullSync: true,
              shouldStop: () => this.isTerminated(jobId),
              signal: this.abortControllers.get(jobId)?.signal,
            }),
            flashscoreScraperService.syncUpcomingFlashscoreMatches({
              shouldStop: () => this.isTerminated(jobId),
            }),
          ]);

          if (isSqliteEnabled() && isScrapingEnabled() && !this.isTerminated(jobId)) {
            flashscoreScraperService.seedAndSyncLeagueRegistry(melbetFixtures);
            try {
              const regByCode = new Map(
                db.getLeagueRegistryAll().map((r) => [r.leagueCode.toLowerCase(), r])
              );
              const leagueStats = new Map<
                string,
                { code: string; name: string; total: number; aligned: number; pop: number }
              >();
              for (const f of melbetFixtures) {
                const c = String(f.league || '').toLowerCase().trim();
                if (!c || c === 'all') continue;
                const hasFs = Boolean(
                  f.flashscoreId ||
                    flashscoreScraperService.resolveFlashscoreMatchId(
                      f.id,
                      f.homeTeam,
                      f.awayTeam,
                      f.matchDate
                    )
                );
                const prev = leagueStats.get(c);
                if (prev) {
                  prev.total++;
                  if (hasFs) prev.aligned++;
                } else {
                  leagueStats.set(c, {
                    code: c,
                    name: f.leagueName || c,
                    total: 1,
                    aligned: hasFs ? 1 : 0,
                    pop: getLeaguePopularityScore(f.league, f.leagueName, f.stage),
                  });
                }
              }
              const lowAlignmentLeagues = Array.from(leagueStats.values())
                .filter((l) => l.total > 0 && l.aligned / l.total < 0.35)
                .sort((a, b) => b.total - a.total || b.pop - a.pop)
                .slice(0, 35);

              const deadlineMs = Date.now() + 45_000;
              const alignBatchSize = 4;
              for (let i = 0; i < lowAlignmentLeagues.length; i += alignBatchSize) {
                if (this.isTerminated(jobId) || Date.now() >= deadlineMs) break;
                const batch = lowAlignmentLeagues.slice(i, i + alignBatchSize);
                await Promise.allSettled(
                  batch.map(async (item) => {
                    if (this.isTerminated(jobId) || Date.now() >= deadlineMs) return;
                    const reg = regByCode.get(item.code);
                    let path = reg?.flashscoreUrl;
                    if (!path) {
                      path =
                        (await flashscoreScraperService.discoverFlashscoreTournamentPath(
                          reg?.country,
                          reg?.leagueName || item.name,
                          item.code
                        )) || undefined;
                    }
                    if (path) {
                      await flashscoreScraperService
                        .scrapeLeagueUpcomingFixtures(path, item.code, reg?.leagueName || item.name, reg?.country)
                        .catch(() => ({ scrapedCount: 0, scheduledMatchIds: [] }));
                    }
                  })
                );
              }
            } catch {}
          }

          return melbetFixtures;
        }
      );

      if (this.isTerminated(jobId)) return;

      // Step 4b: Backfill historical archives for under-covered upcoming leagues discovered in Step 4
      // (fixes the reset-sync ordering gap where Step 3 runs before upcoming_fixtures are populated)
      if (isSqliteEnabled() && isScrapingEnabled() && upcoming.length > 0 && !this.isTerminated(jobId)) {
        this.updateProgress(jobId, {
          progress: 46,
          stepIndex: 4,
          totalSteps: 8,
          upcomingCount: upcoming.length,
          currentStep: 'Backfilling historical archives for newly discovered under-covered leagues...',
        });
        await this.runStepWithTimeout(
          jobId,
          'Upcoming leagues archive backfill',
          95_000,
          () =>
            flashscoreScraperService.syncHistoricalArchivesForUpcomingLeagues(upcoming, {
              maxLeagues: 45,
              minHistoricalThreshold: 50,
              maxSeasons: 2,
              deadlineMs: 90_000,
              shouldStop: () => this.isTerminated(jobId),
            })
        ).catch((bfErr: any) => {
          if (this.isTerminated(jobId)) return { leaguesAttempted: 0, matchesInserted: 0 };
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'SyncJobService',
            message: `Post-Step-4 archive backfill notice: ${bfErr?.message || bfErr}`,
          });
          return { leaguesAttempted: 0, matchesInserted: 0 };
        });
      }

      if (this.isTerminated(jobId)) return;

      // Step 5: Scrape standings for all discovered & catalog leagues via official Flashscore endpoints
      this.updateProgress(jobId, {
        progress: 52,
        stepIndex: 5,
        totalSteps: 8,
        upcomingCount: upcoming.length,
        currentStep: 'Discovering and scraping standings tables for all catalog leagues...',
      });
      await this.runStepWithTimeout(
        jobId,
        'All-catalog standings sync',
        180_000,
        () =>
          flashscoreScraperService.syncAllCatalogStandings(
            (processed, total, saved) => {
              if (this.isTerminated(jobId)) return;
              const pct = total > 0 ? Math.min(68, Math.round(52 + (processed / total) * 16)) : 60;
              this.updateProgress(jobId, {
                progress: pct,
                stepIndex: 5,
                totalSteps: 8,
                currentStep: `Scraping league standings (${processed}/${total} checked, ${saved} tables saved)...`,
              });
            },
            { shouldStop: () => this.isTerminated(jobId) }
          )
      ).catch((standErr: any) => {
        if (this.isTerminated(jobId)) return { totalAttempted: 0, savedCount: 0 };
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'SyncJobService',
          message: `Full data sync standings notice: ${standErr?.message || standErr}`,
        });
        return { totalAttempted: 0, savedCount: 0 };
      });

      if (this.isTerminated(jobId)) return;

      // Step 6: Hydrate H2H & recent form (SQLite historical for Melbet fixtures, Flashscore feeds where applicable)
      this.updateProgress(jobId, {
        progress: 70,
        stepIndex: 6,
        totalSteps: 8,
        upcomingCount: upcoming.length,
        currentStep: 'Building Head-to-Head (H2H) & recent form profiles for upcoming matches...',
      });
      await this.runStepWithTimeout(
        jobId,
        'H2H prefetch',
        100_000,
        () =>
          flashscoreScraperService.prefetchH2HForUpcomingFixtures(
            upcoming,
            450,
            8,
            () => this.isTerminated(jobId)
          )
      ).catch((h2hErr: any) => {
        if (this.isTerminated(jobId)) return 0;
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'SyncJobService',
          message: `Full data sync H2H prefetch notice: ${h2hErr?.message || h2hErr}`,
        });
        return 0;
      });

      if (this.isTerminated(jobId)) return;

      await this.runStepWithTimeout(
        jobId,
        'Tactical summary prefetch',
        45_000,
        () =>
          flashscoreScraperService.prefetchTacticalSummariesForUpcomingFixtures(
            upcoming,
            80,
            6,
            () => this.isTerminated(jobId)
          )
      ).catch((tacErr: any) => {
        if (this.isTerminated(jobId)) return 0;
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'SyncJobService',
          message: `Full data sync tactical summary notice: ${tacErr?.message || tacErr}`,
        });
        return 0;
      });

      if (this.isTerminated(jobId)) return;

      // Step 7: Scrape Melbet pre-match all-markets odds (unlimited upcoming matches) & enrich recent shot statistics
      this.updateProgress(jobId, {
        progress: 80,
        stepIndex: 7,
        totalSteps: 8,
        currentStep: `Scraping Melbet market odds for all ${upcoming.length} upcoming matches across active leagues...`,
      });

      // Bound Step 7 within remaining job runtime budget (reserving >=105s for shot telemetry, live scores & finalization)
      const maxJobEndAt = job.startTime + FULL_SYNC_MAX_DURATION_MS;
      const reserveAfterMelbetMs = 105_000;
      const remainingMelbetBudgetMs = Math.max(60_000, maxJobEndAt - Date.now() - reserveAfterMelbetMs);
      const melbetPrefetchTimeout = Math.min(
        Math.max(150_000, upcoming.length * 600),
        remainingMelbetBudgetMs
      );
      const melbetSoftDeadlineMs = Date.now() + Math.max(45_000, melbetPrefetchTimeout - 6_000);

      const jobController = this.abortControllers.get(jobId);
      const melbetStepController = new AbortController();
      const onJobAbortForMelbet = () => {
        if (!melbetStepController.signal.aborted) {
          melbetStepController.abort(new Error('Parent sync job aborted'));
        }
      };
      if (jobController) {
        if (jobController.signal.aborted) {
          onJobAbortForMelbet();
        } else {
          jobController.signal.addEventListener('abort', onJobAbortForMelbet, { once: true });
        }
      }
      const melbetDeadlineTimer = setTimeout(() => {
        if (!melbetStepController.signal.aborted) {
          melbetStepController.abort(new Error('Step 7 budget reached, flushing captured Melbet odds'));
        }
      }, Math.max(45_000, melbetPrefetchTimeout - 6_000));
      if (typeof (melbetDeadlineTimer as any)?.unref === 'function') {
        (melbetDeadlineTimer as any).unref();
      }

      try {
        await this.runStepWithTimeout(
          jobId,
          'Melbet market odds prefetch',
          melbetPrefetchTimeout,
          () =>
            melbetOddsService.prefetchOddsForUpcomingFixtures(
              upcoming,
              0, // 0 = all upcoming matches across all active leagues without limit
              runtimeConstraints.scraperMaxConcurrency,
              (processed, total, fetchedCount) => {
                if (this.isTerminated(jobId)) return;
                const pct = total > 0 ? Math.min(88, Math.round(80 + (processed / total) * 8)) : 84;
                this.updateProgress(jobId, {
                  progress: pct,
                  stepIndex: 7,
                  totalSteps: 8,
                  currentStep: `Scraping Melbet market odds (${processed}/${total} matches, ${fetchedCount} odds captured)...`,
                });
              },
              {
                forceRefreshAll: Boolean(options.resetDatabase || options.resetRawFeeds),
                shouldStop: () => this.isTerminated(jobId) || Date.now() >= melbetSoftDeadlineMs,
                signal: melbetStepController.signal,
              }
            )
        );
      } catch (oddsErr: any) {
        if (this.isTerminated(jobId)) return;
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'SyncJobService',
          message: `Full data sync Melbet odds prefetch note: ${oddsErr?.message || oddsErr}`,
        });
      } finally {
        clearTimeout(melbetDeadlineTimer);
        if (jobController) {
          jobController.signal.removeEventListener('abort', onJobAbortForMelbet);
        }
      }

      if (this.isTerminated(jobId)) return;

      this.updateProgress(jobId, {
        progress: 88,
        stepIndex: 7,
        totalSteps: 8,
        currentStep: 'Enriching recent shot telemetry into SQLite...',
      });

      await this.runStepWithTimeout(
        jobId,
        'Shot statistics enrichment',
        45_000,
        () =>
          flashscoreScraperService.enrichHistoricalShotStatsForUpcomingTeams(
            upcoming,
            70,
            runtimeConstraints.scraperMaxConcurrency,
            () => this.isTerminated(jobId)
          )
      ).catch((shotErr: any) => {
        if (this.isTerminated(jobId)) return 0;
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'SyncJobService',
          message: `Full data sync shot telemetry note: ${shotErr?.message || shotErr}`,
        });
        return 0;
      });

      if (this.isTerminated(jobId)) return;

      const upcomingTotal = upcoming.length;

      // Release large transient scraper/Melbet objects before Step 8 & worker index rebuild on Railway 512MB containers
      melbetOddsService.trimIdleCaches();
      upcoming.length = 0;
      if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
        const mem = getRuntimeMemoryStats();
        if (mem.rssMB > mem.ramBudgetMB * 0.65) {
          try {
            global.gc();
          } catch {}
        }
      }

      // Step 8: Scrape active live scores (pure data scraping, no prediction calculation)
      this.updateProgress(jobId, {
        progress: 91,
        stepIndex: 8,
        totalSteps: 8,
        currentStep: 'Scraping active live scores and updating database...',
      });

      const liveScores = await this.runStepWithTimeout(
        jobId,
        'Live scores scrape',
        25_000,
        () => flashscoreScraperService.getLiveScores()
      ).catch(() => []);

      if (this.isTerminated(jobId)) return;

      let liveEnrichedCount = 0;

      if (liveScores && liveScores.length > 0) {
        const enrichedLive = attachPredictionsToLiveScores(liveScores);
        await db.saveUpcomingFixtures(enrichedLive);
        liveEnrichedCount = enrichedLive.length;
      }

      if (this.isTerminated(jobId)) return;

      if (isSqliteEnabled()) {
        // Strict post-sync ordering: invalidate historical cache -> settle newly scraped finished results ->
        // refresh Volatilities -> League Rules -> League Performance Rankings -> rebuild worker index
        try {
          ServerEngine.invalidateHistoricalUniverseCache();
        } catch {}
        try {
          await predictionsDb.reconcileStaleMatches(true);
        } catch {}
        try {
          const { allMatches } = ServerEngine.ensureVolatilitiesAndRulesFresh();
          ServerEngine.ensureCalibrationProfileFresh(allMatches);
        } catch {}
        try {
          leaguePerformanceDb.recomputeAndPersistRankings();
        } catch {}
        try {
          if (getAutoOptimizeDbEnabled()) {
            runSqliteStorageMaintenance({
              preserveAllData: true,
              vacuumIfTight: true,
              quiet: true,
            });
          } else {
            checkpointSqliteWal('PASSIVE');
          }
          fixturesWorkerService.invalidate('all');
          await fixturesWorkerService.ensureIndexReady(true);
        } catch {}
      }
      const histPredCount = predictionsDb.countHistoricalPredictions();
      invalidatePublicPerformanceCache();

      if (isSqliteEnabled() && isScrapingEnabled() && !this.isTerminated(jobId)) {
        try {
          hydrationWorkerService.enqueueMissingDataForUpcoming();
        } catch {}
      } else {
        completenessService.invalidateCache();
      }

      const updatedStats = await collectEngineStatsSummary();
      const totalStoredPredictions = updatedStats.predictionsCount;

      const finalMessage = options.resetDatabase || options.resetRawFeeds
        ? `Full Data Sync complete (${syncRes.matchesCount} historical, ${upcomingTotal} upcoming, ${liveEnrichedCount} live)`
        : `Full Data Sync complete (${upcomingTotal} upcoming refreshed, ${liveEnrichedCount} live)`;

      const now = Date.now();
      this.updateProgress(jobId, {
        status: 'COMPLETED',
        progress: 100,
        currentStep: 'Completed',
        matchesCount: syncRes.matchesCount,
        upcomingCount: upcomingTotal,
        predictionsCount: totalStoredPredictions,
        historicalPredictionsCount: histPredCount,
        livePredictionsCount: liveEnrichedCount,
        stats: updatedStats,
        message: finalMessage,
        endTime: now,
      });

      loggerService.addLog({
        level: 'SUCCESS',
        category: 'DATABASE',
        source: 'SyncJobService',
        message: `Full Data Sync job ${jobId} finished in ${((now - job.startTime) / 1000).toFixed(1)}s (${upcomingTotal} upcoming, ${liveEnrichedCount} live)`,
        details: { stats: updatedStats },
      });

      if (isSqliteEnabled() && isScrapingEnabled()) {
        setTimeout(() => {
          hydrationWorkerService.start();
        }, 400);
      }
    } catch (err: any) {
      if (job.status === 'CANCELLED') return;
      const errMsg = err?.message || 'Sync worker encountered an error';
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'SyncJobService',
        message: `Sync job ${jobId} failed: ${errMsg}`,
      });

      const currentJob = this.jobs.get(jobId);
      if (currentJob && currentJob.status !== 'CANCELLED') {
        const now = Date.now();
        currentJob.status = 'FAILED';
        currentJob.error = errMsg;
        currentJob.currentStep = 'Failed';
        currentJob.endTime = now;
        currentJob.lastUpdatedAt = now;
        this.persistJobState(currentJob, true);
      }
    } finally {
      this.abortControllers.delete(jobId);
      const currentJob = this.jobs.get(jobId);
      if (currentJob && (currentJob.status === 'RUNNING' || currentJob.status === 'PENDING')) {
        const now = Date.now();
        currentJob.status = 'FAILED';
        currentJob.error = currentJob.error || 'Full Data Sync worker exited unexpectedly';
        currentJob.currentStep = 'Failed';
        currentJob.endTime = now;
        currentJob.lastUpdatedAt = now;
        this.persistJobState(currentJob, true);
      }
    }
  }

  private async executePredictionJob(jobId: string, options: { resetData: boolean } = { resetData: false }): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    loggerService.addLog({
      level: 'INFO',
      category: 'PREDICTION',
      source: 'SyncJobService',
      message: `Initiating pure database prediction update job ${jobId} (resetData=${options.resetData}, zero external scraper calls)`,
    });

    try {
      if (!isSqliteEnabled() || this.isTerminated(jobId)) return;

      // Step 1: Reconcile any finished/live predictions first so completed matches graduate to Prediction History
      // before refreshing unstarted upcoming predictions, then query upcoming fixtures strictly from local DB.
      this.updateProgress(jobId, {
        progress: 8,
        stepIndex: 1,
        totalSteps: 3,
        currentStep: options.resetData
          ? 'Querying upcoming fixtures from database...'
          : 'Reconciling finished results & querying upcoming fixtures from database...',
      });

      if (!options.resetData && isSqliteEnabled()) {
        await predictionsDb.reconcileAndSyncResults({ force: false }).catch((recErr: any) => {
          console.warn('[SyncJobService] Pre-prediction reconciliation note:', recErr?.message || recErr);
        });
      }

      if (!isSqliteEnabled() || this.isTerminated(jobId)) return;

      let upcoming = getUnstartedUpcomingFixturesForPrediction();
      this.touchHeartbeat(jobId);

      const initialCount = upcoming.length;

      if (initialCount === 0) {
        let backfilledCompleted = 0;
        if (options.resetData) {
          await predictionsDb.clearPredictions('all', 'reset_predictions');
          db.clearAllPredictionData();
        } else {
          backfilledCompleted = predictionsDb.backfillAllMarketPredictionsSync().updatedCount;
        }
        if (isSqliteEnabled()) {
          try {
            checkpointSqliteWal('PASSIVE');
            fixturesWorkerService.invalidate();
            await fixturesWorkerService.ensureIndexReady(true);
          } catch {}
        }
        this.updateProgress(jobId, {
          status: 'COMPLETED',
          progress: 100,
          currentStep: 'Completed',
          matchesCount: backfilledCompleted,
          skippedCount: 0,
          upcomingCount: 0,
          predictionsCount: predictionsDb.count('all'),
          message: options.resetData
            ? 'Existing prediction data reset; no upcoming fixtures found in database.'
            : backfilledCompleted > 0
            ? `Updated ${backfilledCompleted} stored prediction(s) to include all markets & combo bet predictions; no upcoming fixtures pending.`
            : 'No upcoming fixtures found in database to update.',
          endTime: Date.now(),
        });
        return;
      }

      if (this.isTerminated(jobId)) return;

      // Explicit destructive reset runs before hydration when user opted into resetting existing data;
      // non-reset updates keep existing upcoming predictions visible until hydration finishes cleanly.
      if (options.resetData) {
        this.updateProgress(jobId, {
          progress: 14,
          stepIndex: 2,
          totalSteps: 3,
          upcomingCount: initialCount,
          matchesCount: 0,
          skippedCount: 0,
          currentStep: `Resetting all existing prediction data and caches before calculating all-market & combo predictions for ${initialCount} matches...`,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await this.runStepWithTimeout(jobId, 'Resetting existing prediction data', 90_000, async () => {
          await predictionsDb.clearPredictions('all', 'reset_predictions');
          db.clearAllPredictionData();
        });
      }

      if (this.isTerminated(jobId)) return;

      // Step 2: Hydrate fresh Melbet odds (respecting kickoff-proximity TTLs) + bounded H2H/tactical context BEFORE calculating predictions
      if (isScrapingEnabled() && isSqliteEnabled() && !this.isTerminated(jobId)) {
        this.updateProgress(jobId, {
          progress: 18,
          stepIndex: 2,
          totalSteps: 3,
          upcomingCount: initialCount,
          currentStep: 'Refreshing imminent Melbet odds, missing H2H, and tactical absences before running prediction engine...',
        });
        await this.runStepWithTimeout(
          jobId,
          'Melbet odds hydration',
          35_000,
          () =>
            melbetOddsService.prefetchOddsForUpcomingFixtures(upcoming, 120, 6, undefined, {
              skipPredictionSync: true,
              shouldStop: () => this.isTerminated(jobId),
              signal: this.abortControllers.get(jobId)?.signal,
            })
        ).catch((oddsErr: any) => {
          if (this.isTerminated(jobId)) return 0;
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'SyncJobService',
            message: `Prediction job Melbet odds notice: ${oddsErr?.message || oddsErr}`,
          });
          return 0;
        });
        if (this.isTerminated(jobId)) return;

        await this.runStepWithTimeout(
          jobId,
          'Bounded H2H hydration',
          75_000,
          async () => {
            return flashscoreScraperService.prefetchH2HForUpcomingFixtures(
              upcoming,
              450,
              8,
              () => this.isTerminated(jobId)
            );
          }
        ).catch(() => 0);
        if (this.isTerminated(jobId)) return;

        await this.runStepWithTimeout(
          jobId,
          'Bounded tactical summary hydration',
          20_000,
          () =>
            flashscoreScraperService.prefetchTacticalSummariesForUpcomingFixtures(
              upcoming,
              45,
              6,
              () => this.isTerminated(jobId)
            )
        ).catch(() => 0);
        if (this.isTerminated(jobId)) return;
      } else if (isSqliteEnabled() && !this.isTerminated(jobId)) {
        // Pure local SQLite H2H hydration (zero network) when remote scraping is off
        await flashscoreScraperService
          .prefetchH2HForUpcomingFixtures(upcoming, 0, 1, () => this.isTerminated(jobId), {
            allowLocalFallback: true,
          })
          .catch(() => 0);
      }

      if (this.isTerminated(jobId)) return;

      // Re-query unstarted upcoming fixtures after hydration so newly scraped tactical metadata/odds are attached
      // and any fixtures that kicked off during Step 2 are excluded cleanly before purging upcoming predictions.
      upcoming = getUnstartedUpcomingFixturesForPrediction();
      const totalCount = upcoming.length;
      ServerEngine.invalidateHistoricalUniverseCache();

      if (!options.resetData) {
        this.updateProgress(jobId, {
          progress: 21,
          stepIndex: 2,
          totalSteps: 3,
          upcomingCount: totalCount,
          currentStep: `Preparing fresh prediction slate for ${totalCount} unstarted matches...`,
        });
        await this.runStepWithTimeout(jobId, 'Refreshing upcoming prediction slate', 90_000, async () => {
          await predictionsDb.clearPredictions('upcoming', 'update_predictions');
        });
      }

      if (this.isTerminated(jobId)) return;

      // Step 3: Recalculate all-market + combo predictions in chunks using fresh DB + Melbet odds data
      const existingCompletedCount = predictionsDb.count('completed');
      this.updateProgress(jobId, {
        progress: 22,
        stepIndex: 3,
        totalSteps: 3,
        upcomingCount: totalCount,
        currentStep: `Calculating Melbet-calibrated markets & combo predictions for ${totalCount} matches in chunks...`,
      });

      const { predictedCount, skippedCount, melbetOddsCount, highData90Count } = await this.runStepWithTimeout(
        jobId,
        'Prediction calculation',
        PREDICTION_JOB_MAX_DURATION_MS - 60_000,
        () =>
          ServerEngine.recalculateUpcomingFromDbInChunks(
            upcoming,
            150,
            (processed, total, predicted, skipped) => {
              if (this.isTerminated(jobId)) return;
              const pct = total > 0 ? Math.min(95, Math.round(22 + (processed / total) * 73)) : 95;
              this.updateProgress(jobId, {
                progress: pct,
                matchesCount: predicted,
                skippedCount: skipped,
                upcomingCount: totalCount,
                predictionsCount: existingCompletedCount + predicted,
                currentStep: `Calculated all markets & combos for ${processed}/${total} matches (${predicted} predicted, ${skipped} skipped)`,
              });
            },
            {
              skipRemoteH2H: true,
              alreadyClearedUpcoming: true,
              collectFixtures: false,
              shouldCancel: () => this.isTerminated(jobId),
            }
          )
      );

      if (this.isTerminated(jobId)) return;

      if (isSqliteEnabled()) {
        try {
          leaguePerformanceDb.recomputeAndPersistRankings();
        } catch {}
        this.updateProgress(jobId, {
          progress: 97,
          stepIndex: 3,
          totalSteps: 3,
          matchesCount: predictedCount,
          skippedCount,
          upcomingCount: totalCount,
          predictionsCount: existingCompletedCount + predictedCount,
          currentStep: 'Preparing prediction feed for display...',
        });
        try {
          checkpointSqliteWal('PASSIVE');
          fixturesWorkerService.invalidate();
          await fixturesWorkerService.ensureIndexReady(true);
          await fixturesWorkerService.getFeaturedHighConfidenceTips(true).catch(() => null);
        } catch {}
      }
      invalidatePublicPerformanceCache();

      if (this.isTerminated(jobId)) return;

      if (isSqliteEnabled()) {
        try {
          if (isScrapingEnabled()) {
            hydrationWorkerService.enqueueMissingDataForUpcoming();
          } else {
            completenessService.evaluateFleetCompleteness({ persist: true, quiet: true });
          }
        } catch {}
      }

      const finalStats = await collectEngineStatsSummary();
      const totalPredictionsCount = finalStats.predictionsCount;
      const finalMessage = `Successfully calculated all-market & combo predictions for ${predictedCount} upcoming matches (${melbetOddsCount} w/ Melbet odds, ${highData90Count} >=90% data, ${skippedCount} skipped).`;

      const now = Date.now();
      this.updateProgress(jobId, {
        status: 'COMPLETED',
        progress: 100,
        currentStep: 'Completed',
        matchesCount: predictedCount,
        skippedCount: skippedCount,
        upcomingCount: totalCount,
        predictionsCount: totalPredictionsCount,
        stats: finalStats,
        message: finalMessage,
        endTime: now,
      });

      loggerService.addLog({
        level: 'SUCCESS',
        category: 'PREDICTION',
        source: 'SyncJobService',
        message: `Prediction update job ${jobId} completed: ${predictedCount} predicted (${melbetOddsCount} w/ Melbet odds, ${highData90Count} >=90% data), ${skippedCount} skipped`,
        details: { predictedCount, skippedCount, melbetOddsCount, highData90Count, totalUpcoming: totalCount, totalPredictionsCount },
      });

      if (isSqliteEnabled() && isScrapingEnabled()) {
        setTimeout(() => {
          hydrationWorkerService.start();
        }, 400);
      }
    } catch (err: any) {
      if (job.status === 'CANCELLED') return;
      const errMsg = err?.message || 'Prediction recalculation worker encountered an error';
      loggerService.addLog({
        level: 'ERROR',
        category: 'PREDICTION',
        source: 'SyncJobService',
        message: `Prediction update job ${jobId} failed: ${errMsg}`,
      });

      const currentJob = this.jobs.get(jobId);
      if (currentJob && currentJob.status !== 'CANCELLED') {
        const now = Date.now();
        currentJob.status = 'FAILED';
        currentJob.error = errMsg;
        currentJob.currentStep = 'Failed';
        currentJob.endTime = now;
        currentJob.lastUpdatedAt = now;
        this.persistJobState(currentJob, true);
      }
    } finally {
      this.abortControllers.delete(jobId);
      const currentJob = this.jobs.get(jobId);
      if (currentJob && (currentJob.status === 'RUNNING' || currentJob.status === 'PENDING')) {
        const now = Date.now();
        currentJob.status = 'FAILED';
        currentJob.error = currentJob.error || 'Prediction recalculation worker exited unexpectedly';
        currentJob.currentStep = 'Failed';
        currentJob.endTime = now;
        currentJob.lastUpdatedAt = now;
        this.persistJobState(currentJob, true);
      }
    }
  }
}

export const syncJobService = new SyncJobService();

// Lightweight non-destructive background maintenance check (every 30 min, idle-gated, never deletes records)
const AUTO_OPTIMIZE_INTERVAL_MS = 30 * 60 * 1000;
const AUTO_OPTIMIZE_MIN_AGE_MS = 6 * 60 * 60 * 1000;
const autoOptimizeTimer = setInterval(() => {
  try {
    if (!isSqliteEnabled() || !getAutoOptimizeDbEnabled()) return;
    if (syncJobService.getActiveJob()) return;
    const report = getDatabaseStorageReport();
    const lastMs = report.lastMaintenance?.ranAt ? Date.parse(report.lastMaintenance.ranAt) : 0;
    const stale = !lastMs || !Number.isFinite(lastMs) || Date.now() - lastMs >= AUTO_OPTIMIZE_MIN_AGE_MS;
    const needsSpaceWork = report.reclaimableMB >= 12 || report.walMB >= 24;
    if (stale || needsSpaceWork) {
      const mem = getRuntimeMemoryStats();
      const allowVacuum =
        !runtimeConstraints.isLowMemoryMode && mem.rssMB < mem.ramBudgetMB * runtimeConstraints.softTrimRssRatio;
      runSqliteStorageMaintenance({
        preserveAllData: true,
        vacuumIfTight: allowVacuum,
        quiet: true,
      });
    }
  } catch {}
}, AUTO_OPTIMIZE_INTERVAL_MS);
if (typeof autoOptimizeTimer.unref === 'function') {
  autoOptimizeTimer.unref();
}
