import { db } from '../core/db.js';
import { leaguePerformanceDb } from '../core/leaguePerformanceDb.js';
import { predictionsDb } from '../core/predictionsDb.js';
import {
  checkpointSqliteWal,
  isSqliteEnabled,
  shrinkSqliteMemory,
} from '../core/sqliteClient.js';
import { authDb } from '../core/authDb.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { flashscoreScraperService } from './flashscoreScraperService.js';
import { syncEspnLeagues } from './espnSyncService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { ServerEngine } from '../core/serverEngine.js';
import { fixturesWorkerService } from './fixturesWorkerService.js';
import { formatErrorDetails, loggerService } from './loggerService.js';
import { cleanFixtureId, Fixture, SyncJobStepAction, SyncJobStepRecord } from '../core/types.js';
import { getRelativeDateStr, isMatchStarted } from '../core/dateUtils.js';
import { cleanStr, isSimulationLeague } from '../core/leagueMapper.js';
import { LiveScore } from '../providers/types.js';
import { getRuntimeMemoryStats, runtimeConstraints } from '../core/runtimeProfile.js';
import { invalidatePublicPerformanceCache } from './publicMetricsService.js';
import { completenessService } from '../core/completenessService.js';
import { hydrationWorkerService } from './hydrationWorkerService.js';
import { getLeaguePopularityScore } from '../core/leaguePriority.js';
import {
  buildMelbetAvailabilitySnapshot,
  filterFixturesByMelbetAvailabilitySnapshot,
  isFixtureGatedOutBySnapshot,
  isMelbetAvailabilitySnapshotFresh,
  matchFixturesToMelbet,
  MELBET_AVAILABILITY_SETTING_KEY,
  MelbetAvailabilitySnapshot,
} from './melbetAvailability.js';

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
  /** Melbet availability funnel (Stage 2): Flashscore upcoming universe. */
  flashscoreUpcomingCount?: number;
  /** Melbet availability funnel: upcoming matches found on Melbet. */
  melbetAvailableCount?: number;
  /** Melbet availability funnel: upcoming matches not on Melbet (listed, not scraped). */
  melbetSkippedCount?: number;
  /** True when the Melbet check itself failed and the run fell back to scraping all matches. */
  melbetAvailabilityFallback?: boolean;
  predictionsCount: number;
  historicalPredictionsCount: number;
  livePredictionsCount: number;
  message?: string;
  error?: string;
  stats?: any;
  steps?: SyncJobStepRecord[];
  startTime: number;
  lastUpdatedAt: number;
  endTime?: number;
  timedOut?: boolean;
  jobType?: 'FULL' | 'PREDICTIONS';
  resumedAt?: number;
  resumeCount?: number;
  mode?: 'merge' | 'reset';
  etaSeconds?: number | null;
  oddsCount?: number;
  standingsCount?: number;
  h2hCount?: number;
  shotsCount?: number;
  memoryRssMB?: number;
  connectionLost?: boolean;
  offline?: boolean;
  reconnectAttempt?: number;
  connectionStatusMessage?: string;
}

export interface FullSyncJobOptions {
  resetDatabase?: boolean;
  resetRawFeeds?: boolean;
  autoCalculatePredictions?: boolean;
  startFromStep?: number;
}

export const FULL_SYNC_STEP_TITLES = [
  'Prepare & Reconcile',
  'Discover Schedules & History',
  'Enrich Odds, Context & Standings',
  'Calibrate, Predict & Index',
];

function getPredictionStepTitles(resetData: boolean): string[] {
  return [
    'Reconcile Results & Query Slate',
    resetData ? 'Reset Slate & Hydrate Context' : 'Hydrate Odds & H2H Context',
    'Calibrate, Predict & Warm Accumulators',
  ];
}

// 90-min safety watchdogs (were 16-min hard caps): the job watchdog and boot
// recovery treat a job older than this as expired/runaway and fail it
// gracefully with a log line. They are runaway guards, not coverage caps —
// the lanes below are bounded by them instead of by per-lane minute caps.
export const FULL_SYNC_MAX_DURATION_MS = 90 * 60 * 1000; // 90 min safety watchdog for parallel 4-stage global sync + predictions
export const PREDICTION_JOB_MAX_DURATION_MS = 90 * 60 * 1000; // 90 min safety watchdog for huge fixture lists
export const JOB_INACTIVITY_TIMEOUT_MS = 120 * 1000; // 120s without progress/heartbeat = stalled

// Odds-cap-347 fix (2026-12-31): the Full Sync odds lane and Stage 4
// budgeted time as N x a small per-fixture allowance (400 ms / 600 ms)
// while the real per-fixture cost is ~1.7-2.3 s — a per-fixture
// GetGameZip fallback once the today-only Melbet top listing is
// exhausted (~2.3 s), and a sequential inline remote H2H fetch per
// fixture without cached H2H in Stage 4 (~1.7 s). Both steps therefore
// timed out at ~1/3 of a ~1,000-fixture set (~347 of 1,116 live) while
// the standalone job (89-min budget) completed it. The allowances
// below are calibrated to the measured costs, and both steps also take
// the remaining 90-min job watchdog (minus a reserve for the later
// stages) when that is larger — the same remaining-budget pattern the
// second odds pass already used. The 90-min watchdog, the memory
// governor and chunking stay the safety net; nothing here removes a
// bound, it only stops the per-fixture allowances from being the
// binding constraint.
export const FULL_SYNC_ODDS_LANE_PER_FIXTURE_MS = 2000;
export const FULL_SYNC_STAGE4_PER_FIXTURE_MS = 2000;
export const FULL_SYNC_STAGE4_RESERVE_MIN_MS = 105_000;
export const FULL_SYNC_COMPLETION_RESERVE_MS = 300_000;

/** Wall-clock reserve Stage 4 needs: ~2 s/fixture with inline H2H
 * fetches (the old flat 105 s reserve assumed Stage 4 was CPU-only). */
export function fullSyncStage4ReserveMs(fixtureCount: number): number {
  return Math.max(FULL_SYNC_STAGE4_RESERVE_MIN_MS, fixtureCount * FULL_SYNC_STAGE4_PER_FIXTURE_MS);
}

/** Full Sync odds-lane budget: up to N x 2 s of wall clock (at the
 * low-memory concurrency of 2 that covers ~1.7x the set at ~2.3 s per
 * GetGameZip), never past the watchdog minus the Stage 4 reserve. */
export function computeFullSyncOddsLaneTimeoutMs(
  fixtureCount: number,
  jobStartMs: number,
  nowMs = Date.now()
): number {
  const remainingBudgetMs = Math.max(
    45_000,
    jobStartMs + FULL_SYNC_MAX_DURATION_MS - nowMs - fullSyncStage4ReserveMs(fixtureCount)
  );
  return Math.min(
    Math.max(90_000, fixtureCount * FULL_SYNC_ODDS_LANE_PER_FIXTURE_MS),
    remainingBudgetMs
  );
}

/** Full Sync Stage 4 budget: the largest of the floor, the old
 * per-fixture term, and the remaining watchdog minus the completion
 * reserve — so a ~1,000-fixture set gets ~40 min instead of ~10. */
export function computeFullSyncStage4TimeoutMs(
  fixtureCount: number,
  jobStartMs: number,
  nowMs = Date.now()
): number {
  return Math.max(
    300_000,
    fixtureCount * 600,
    jobStartMs + FULL_SYNC_MAX_DURATION_MS - nowMs - FULL_SYNC_COMPLETION_RESERVE_MS
  );
}
const COMPLETED_JOB_RETENTION_MS = runtimeConstraints.isLowMemoryMode ? 10 * 60 * 1000 : 30 * 60 * 1000;
const WATCHDOG_INTERVAL_MS = 5000;
const DB_PERSIST_HEARTBEAT_THROTTLE_MS = 2500;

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

        const savedOptions =
          saved.options && typeof saved.options === 'object' ? saved.options : {};
        const priorResumes = Number(
          savedOptions._resumeCount ?? (savedOptions._resumedAt ? 1 : 0)
        );
        if (priorResumes >= 1) {
          const exhaustedJob: SyncJobState = {
            ...saved,
            status: 'FAILED',
            error: 'Background job was interrupted more than once and stopped automatically to prevent retry loops.',
            currentStep: 'Failed (Stopped After Repeated Restart)',
            endTime: now,
            lastUpdatedAt: now,
          };
          db.upsertSyncJob(exhaustedJob);
          continue;
        }

        const nextOptions = {
          ...savedOptions,
          _resumedAt: now,
          _resumeCount: priorResumes + 1,
        };
        const resumedJob: SyncJobState = {
          ...saved,
          status: 'RUNNING',
          resumedAt: now,
          resumeCount: priorResumes + 1,
          lastUpdatedAt: now,
          currentStep:
            saved.jobType === 'PREDICTIONS'
              ? 'Server reconnected — resuming Calculate Predictions...'
              : 'Server reconnected — resuming Full Data Sync...',
        };

        this.jobs.set(resumedJob.id, resumedJob);
        this.abortControllers.set(resumedJob.id, new AbortController());
        this.startWatchdog();
        this.persistJobState(resumedJob, true, nextOptions);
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
            // Map both legacy 8-step and new 4-stage persisted jobs cleanly onto 1..4.
            // Never wipe already-persisted data; if interrupted in Stage 3 (enrichment), advance to Stage 4.
            const legacyTotal = saved.totalSteps || 4;
            const rawStep = saved.stepIndex || 1;
            const normalizedStep =
              legacyTotal > 4
                ? rawStep >= 7
                  ? 4
                  : Math.min(4, Math.max(1, Math.ceil(rawStep / 2)))
                : Math.min(4, Math.max(1, rawStep));
            const resumeStep = normalizedStep === 3 ? 4 : normalizedStep;
            this.executeJob(resumedJob.id, {
              resetDatabase: false,
              resetRawFeeds: false,
              autoCalculatePredictions: true,
              startFromStep: resumeStep,
            }).catch((err) => {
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
    const prevUpdatedAt = job.lastUpdatedAt || job.startTime;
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

    const lastStageActions =
      job.steps
        ?.find((s) => s.stepIndex === job.stepIndex)
        ?.actions?.slice(-4)
        .map((a) => ({ id: a.id, status: a.status, text: a.text })) || [];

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
        currentStep: job.currentStep,
        elapsedMs: now - job.startTime,
        inactiveMs: Math.max(0, now - prevUpdatedAt),
        memoryRssMB: getRuntimeMemoryStats().rssMB,
        lastStageActions,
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

  private createInitialSteps(jobType: 'FULL' | 'PREDICTIONS', resetData = false): SyncJobStepRecord[] {
    const titles = jobType === 'PREDICTIONS' ? getPredictionStepTitles(resetData) : FULL_SYNC_STEP_TITLES;
    return titles.map((title, idx) => ({
      stepIndex: idx + 1,
      title,
      status: idx === 0 ? 'running' : 'pending',
      ...(idx === 0 ? { startedAt: Date.now() } : {}),
      actions: [],
    }));
  }

  private setStepStatus(
    jobId: string,
    stepIndex: number,
    status: SyncJobStepRecord['status']
  ): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (!Array.isArray(job.steps) || job.steps.length === 0) {
      job.steps = this.createInitialSteps(job.jobType || 'FULL');
    }
    const now = Date.now();
    if (status === 'running') {
      for (const s of job.steps) {
        if (s.stepIndex < stepIndex && s.status === 'running') {
          s.status = 'done';
          s.completedAt = s.completedAt || now;
          for (const a of s.actions) {
            if (a.status === 'running') a.status = 'done';
          }
        }
      }
    }
    const target = job.steps.find((s) => s.stepIndex === stepIndex);
    if (!target) return;
    target.status = status;
    if (status === 'running' && !target.startedAt) {
      target.startedAt = now;
    }
    if (status === 'done' || status === 'skipped' || status === 'failed') {
      target.completedAt = now;
      for (const a of target.actions) {
        if (a.status === 'running') {
          a.status = status === 'skipped' ? 'skipped' : 'done';
        }
      }
    }
  }

  private recordStepAction(
    jobId: string,
    stepIndex: number,
    actionId: string,
    text: string,
    status: SyncJobStepAction['status'] = 'running',
    forcePersist = false
  ): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'CANCELLED' || job.status === 'FAILED') return;
    if (!Array.isArray(job.steps) || job.steps.length === 0) {
      job.steps = this.createInitialSteps(job.jobType || 'FULL');
    }
    this.setStepStatus(jobId, stepIndex, 'running');
    const step = job.steps.find((s) => s.stepIndex === stepIndex);
    if (!step) return;
    const now = Date.now();
    const existing = step.actions.find((a) => a.id === actionId);
    if (existing) {
      existing.text = text;
      existing.status = status;
      existing.timestamp = now;
    } else {
      // Stage 3 runs parallel lanes (Melbet + Flashscore); each lane closes its own action explicitly
      if (stepIndex !== 3) {
        for (const a of step.actions) {
          if (a.status === 'running') a.status = 'done';
        }
      }
      step.actions.push({ id: actionId, text, status, timestamp: now });
    }
    job.lastUpdatedAt = now;
    this.persistJobState(job, forcePersist);
  }

  public startJob(options?: FullSyncJobOptions): SyncJobState {
    if (!isSqliteEnabled() || !isScrapingEnabled()) {
      throw new Error('Load Data is switched off. Enable Load Data manually before starting Full Data Sync.');
    }
    const opts: Required<FullSyncJobOptions> = {
      resetDatabase: false,
      resetRawFeeds: false,
      autoCalculatePredictions: true,
      startFromStep: 1,
      ...options,
    };
    const existing = this.getActiveJob();
    if (existing) {
      if (existing.jobType === 'FULL') {
        return existing;
      }
      throw new Error(`Another background process (${existing.jobType}) is currently running. Wait for completion or cancel it first.`);
    }

    const now = Date.now();
    const jobId = `sync_${now}_${Math.random().toString(36).substring(2, 7)}`;
    const initialSteps = this.createInitialSteps('FULL', Boolean(opts.resetDatabase || opts.resetRawFeeds));
    const job: SyncJobState = {
      id: jobId,
      status: 'RUNNING',
      progress: 4,
      currentStep: 'Initializing 4-stage parallel sync pipeline...',
      stepIndex: 1,
      totalSteps: FULL_SYNC_STEP_TITLES.length,
      matchesCount: 0,
      upcomingCount: 0,
      predictionsCount: 0,
      historicalPredictionsCount: 0,
      livePredictionsCount: 0,
      oddsCount: 0,
      standingsCount: 0,
      h2hCount: 0,
      shotsCount: 0,
      mode: opts.resetDatabase || opts.resetRawFeeds ? 'reset' : 'merge',
      memoryRssMB: Math.round(getRuntimeMemoryStats().rssMB),
      etaSeconds: null,
      jobType: 'FULL',
      steps: initialSteps,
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
    const initialSteps = this.createInitialSteps('PREDICTIONS', opts.resetData);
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
      steps: initialSteps,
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
    if (partial.status === 'RUNNING' || (job.status === 'RUNNING' && partial.progress !== undefined)) {
      const elapsedSec = Math.max(1, (job.lastUpdatedAt - job.startTime) / 1000);
      if (job.progress >= 8 && job.progress < 100) {
        const estimatedTotalSec = elapsedSec / (job.progress / 100);
        job.etaSeconds = Math.max(1, Math.min(1800, Math.round(estimatedTotalSec - elapsedSec)));
      } else if (job.progress >= 100) {
        job.etaSeconds = 0;
      }
      if (partial.memoryRssMB === undefined) {
        job.memoryRssMB = Math.round(getRuntimeMemoryStats().rssMB);
      }
    }
    if (partial.status === 'COMPLETED' && Array.isArray(job.steps)) {
      job.etaSeconds = 0;
      for (const s of job.steps) {
        if (s.status === 'running' || s.status === 'pending') {
          this.setStepStatus(jobId, s.stepIndex, 'done');
        }
      }
    } else if (partial.status === 'FAILED' && Array.isArray(job.steps)) {
      this.setStepStatus(jobId, job.stepIndex, 'failed');
    } else if (partial.stepIndex && partial.stepIndex !== prevStep) {
      this.setStepStatus(jobId, partial.stepIndex, 'running');
    }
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
    const stepStartedAt = Date.now();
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
          const elapsedMs = Date.now() - stepStartedAt;
          const mem = getRuntimeMemoryStats();
          loggerService.addLog({
            level: 'ERROR',
            category: 'SCRAPER',
            source: 'SyncJobTimeout',
            message: `Step "${stepName}" timed out after ${Math.round(timeoutMs / 1000)}s (job=${jobId})`,
            details: {
              jobId,
              stepName,
              timeoutMs,
              elapsedMs,
              memoryRssMB: mem.rssMB,
              ramBudgetMB: mem.ramBudgetMB,
            },
          });
          reject(new Error(`${stepName} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);

        if (controller) {
          onAbortHandler = () => {
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'SyncJobAbort',
              message: `Step "${stepName}" aborted (${controller.signal.reason instanceof Error ? controller.signal.reason.message : String(controller.signal.reason || 'parent aborted')})`,
              details: {
                jobId,
                stepName,
                elapsedMs: Date.now() - stepStartedAt,
              },
            });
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
    options: FullSyncJobOptions = {}
  ): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const shouldSkipStep = (stepIdx: number): boolean => {
      if (options.startFromStep && options.startFromStep > stepIdx) {
        this.setStepStatus(jobId, stepIdx, 'done');
        this.recordStepAction(
          jobId,
          stepIdx,
          `resume-skip-${stepIdx}`,
          `Step ${stepIdx} already completed before restart`,
          'done',
          true
        );
        return true;
      }
      return false;
    };

    const trimTransientMemory = (aggressive = false) => {
      try {
        flashscoreScraperService.clearCaches();
        melbetOddsService.trimIdleCaches(aggressive);
        completenessService.invalidateCache();
        shrinkSqliteMemory(aggressive);
        try {
          authDb.pragma('shrink_memory');
        } catch {}
        if (aggressive) {
          predictionsDb.trimMemoryCache();
          ServerEngine.invalidateHistoricalUniverseCache();
        }
        const mem = getRuntimeMemoryStats();
        if (aggressive || mem.rssMB >= mem.ramBudgetMB * runtimeConstraints.softTrimRssRatio) {
          if (typeof global.gc === 'function') {
            global.gc();
          }
        }
      } catch {}
    };

    loggerService.setSyncVerboseMode(true);

    const logSyncError = (
      level: 'WARN' | 'ERROR',
      category: 'SCRAPER' | 'DATABASE' | 'PREDICTION' | 'ENGINE',
      subStep: string,
      err: unknown,
      extra?: Record<string, any>
    ) => {
      if (this.isTerminated(jobId) && level !== 'ERROR') return;
      const errDetails = formatErrorDetails(err, {
        jobId,
        subStep,
        stepIndex: job.stepIndex,
        currentStep: job.currentStep,
        memoryRssMB: getRuntimeMemoryStats().rssMB,
        ...extra,
      });
      loggerService.addLog({
        level,
        category,
        source: 'FullSyncTrace',
        message: `[${subStep}] ${errDetails.error || 'Operation failed'}`,
        details: errDetails,
      });
    };

    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'SyncJobService',
      message: `Initiating 4-stage parallel Full Data Sync job ${jobId} (mode=${options.resetDatabase || options.resetRawFeeds ? 'reset' : 'merge'}, verboseTrace=on)`,
      details: {
        jobId,
        options,
        lowMemoryMode: runtimeConstraints.isLowMemoryMode,
        scraperMaxConcurrency: runtimeConstraints.scraperMaxConcurrency,
        memory: getRuntimeMemoryStats(),
      },
    });

    const createScopedController = (softTimeoutMs: number, reason: string) => {
      const parent = this.abortControllers.get(jobId);
      const controller = new AbortController();
      const onParentAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(new Error('Parent sync job aborted'));
        }
      };
      if (parent) {
        if (parent.signal.aborted) {
          onParentAbort();
        } else {
          parent.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'FullSyncDeadline',
            message: `Soft deadline abort fired: ${reason} (${Math.round(softTimeoutMs / 1000)}s)`,
            details: {
              jobId,
              reason,
              softTimeoutMs,
              stepIndex: job.stepIndex,
              memoryRssMB: getRuntimeMemoryStats().rssMB,
            },
          });
          controller.abort(new Error(reason));
        }
      }, softTimeoutMs);
      if (typeof (timer as any)?.unref === 'function') {
        (timer as any).unref();
      }
      return {
        controller,
        deadlineMs: Date.now() + softTimeoutMs,
        cleanup: () => {
          clearTimeout(timer);
          if (parent) {
            parent.signal.removeEventListener('abort', onParentAbort);
          }
        },
      };
    };

    try {
      const totalStages = FULL_SYNC_STEP_TITLES.length; // 4
      const isResetMode = Boolean(options.resetDatabase || options.resetRawFeeds);

      // =========================================================================
      // STAGE 1 (0% -> 12%): Prepare & Reconcile
      // =========================================================================
      if (!shouldSkipStep(1)) {
        if (isResetMode) {
          this.updateProgress(jobId, {
            progress: 5,
            stepIndex: 1,
            totalSteps: totalStages,
            currentStep: 'Clearing target SQLite tables and in-memory caches...',
          });
          this.recordStepAction(
            jobId,
            1,
            'prepare',
            options.resetRawFeeds
              ? 'Purging SQLite tables, raw feeds & scraper caches'
              : 'Purging fixture & prediction tables (retaining raw feeds)',
            'running',
            true
          );
          await this.runStepWithTimeout(jobId, 'Database purge', 120_000, async () => {
            await db.clearAllData(options.resetRawFeeds ?? true, 'fullsync');
            await predictionsDb.clearAll('fullsync');
            flashscoreScraperService.clearCaches();
          });
          this.recordStepAction(jobId, 1, 'prepare', 'Tables and caches cleared cleanly', 'done', true);
          this.recordStepAction(jobId, 1, 'reconcile', 'Skipped reconciliation after clean reset', 'skipped', true);
        } else {
          this.updateProgress(jobId, {
            progress: 6,
            stepIndex: 1,
            totalSteps: totalStages,
            currentStep: 'Reconciling stale matches and checking SQLite health...',
          });
          this.recordStepAction(
            jobId,
            1,
            'reconcile',
            'Reconciling finished and stale match records',
            'running',
            true
          );
          await this.runStepWithTimeout(jobId, 'Stale match reconciliation', 120_000, () =>
            predictionsDb.reconcileStaleMatches()
          );
          this.recordStepAction(jobId, 1, 'reconcile', 'Existing records verified & reconciled (merge mode)', 'done', true);
        }
        this.updateProgress(jobId, { progress: 12, stepIndex: 1, totalSteps: totalStages });
        this.setStepStatus(jobId, 1, 'done');
        trimTransientMemory();
      }

      if (this.isTerminated(jobId)) return;

      // =========================================================================
      // STAGE 2 (12% -> 44%): Discover Schedules & History (Parallel Origins)
      // Lane A: Melbet schedules (+ top listing base odds)
      // Lane B: Flashscore upcoming -> incremental 7d historical results
      // Then the Melbet availability gate: Flashscore is the upcoming
      // universe; only matches Melbet lists flow into backfill and Stages 3/4.
      // =========================================================================
      let upcoming: Fixture[] = [];
      let historicalMatchesCount = 0;
      // Melbet availability gate state (computed in Stage 2, consumed by
      // Stages 3/4): `upcoming` is narrowed to Melbet-available fixtures;
      // the full Flashscore upcoming set is what the gate was checked against.
      let melbetGateActive = false;
      let melbetFallbackUsed = false;
      let flashscoreUpcomingCount = 0;
      let melbetAvailableCount = 0;
      let melbetSkippedCount = 0;
      let availableFixtureIds = new Set<string>();

      if (shouldSkipStep(2)) {
        // No row limit: db.getUpcomingFixtures defaults to 100000 rows, which
        // is the safety bound; the old limit: 4000 silently dropped fixtures.
        upcoming = db.getUpcomingFixtures({ skipSort: true });
        historicalMatchesCount = db.getStatsSummary().totalMatches;
        // Resumed job: Stage 2 ran in the previous attempt — reuse the
        // persisted Melbet availability snapshot so Stages 3/4 stay gated
        // without re-running discovery. A stale/missing snapshot, or one
        // recorded with the Melbet-outage fallback, means ungated (previous
        // behaviour).
        const resumedSnapshot = db.getAppSettingJson<MelbetAvailabilitySnapshot>(
          MELBET_AVAILABILITY_SETTING_KEY
        );
        if (
          isMelbetAvailabilitySnapshotFresh(resumedSnapshot) &&
          resumedSnapshot &&
          !resumedSnapshot.fallbackUsed
        ) {
          melbetGateActive = true;
          availableFixtureIds = new Set(resumedSnapshot.availableIds);
          flashscoreUpcomingCount = resumedSnapshot.flashscoreUpcomingCount;
          melbetAvailableCount = resumedSnapshot.melbetAvailableCount;
          melbetSkippedCount = resumedSnapshot.melbetNotAvailableCount;
          const beforeGate = upcoming.length;
          upcoming = upcoming.filter((f) => availableFixtureIds.has(f.id));
          loggerService.addLog({
            level: 'INFO',
            category: 'SCRAPER',
            source: 'MelbetAvailabilityGate',
            message: `Resumed sync: reusing Melbet availability snapshot (${melbetAvailableCount} available, ${melbetSkippedCount} not on Melbet; ${beforeGate} -> ${upcoming.length} fixtures for scraping)`,
            details: {
              jobId,
              flashscoreUpcomingCount,
              melbetAvailableCount,
              melbetSkippedCount,
              checkedAt: resumedSnapshot.checkedAt,
            },
          });
        }
      } else {
        this.updateProgress(jobId, {
          progress: 14,
          stepIndex: 2,
          totalSteps: totalStages,
          currentStep: 'Discovering schedules & recent results across origins in parallel...',
        });
        this.recordStepAction(jobId, 2, 'lane-melbet-sched', 'Fetching Melbet upcoming schedules & top-listing odds', 'running', true);
        this.recordStepAction(jobId, 2, 'lane-fs-sched', 'Fetching Flashscore schedules & 7-day incremental results', 'running', true);

        let laneMelbetPct = 0;
        let laneFsPct = 0;
        const emitStage2Progress = (text: string) => {
          if (this.isTerminated(jobId)) return;
          const pct = Math.min(36, Math.round(14 + laneMelbetPct * 0.11 + laneFsPct * 0.11));
          this.updateProgress(jobId, {
            progress: pct,
            stepIndex: 2,
            totalSteps: totalStages,
            currentStep: text,
            upcomingCount: upcoming.length,
            matchesCount: historicalMatchesCount,
          });
        };

        // Discovery-lane safety watchdogs (were ~3.7-min hard caps that could
        // truncate schedule/history discovery mid-run); the 90-min job
        // watchdog is the real bound.
        // Stage 1 of the new flow: the Flashscore upcoming slate is the
        // universe; Lane A below fetches the Melbet slate to gate it against.
        let flashscoreUpcoming: Fixture[] = [];
        const melbetSchedScope = createScopedController(900_000, 'Melbet schedule discovery deadline reached');
        const laneMelbet = this.runStepWithTimeout(jobId, 'Melbet upcoming discovery', 910_000, async () => {
          const fixtures = await melbetOddsService.scrapeUpcomingFixtures({
            forceRefresh: true,
            manualFullSync: true,
            shouldStop: () => this.isTerminated(jobId) || Date.now() >= melbetSchedScope.deadlineMs,
            signal: melbetSchedScope.controller.signal,
          });
          upcoming = fixtures;
          laneMelbetPct = 100;
          this.recordStepAction(
            jobId,
            2,
            'lane-melbet-sched',
            `Melbet schedules: ${fixtures.length.toLocaleString()} upcoming fixtures captured`,
            'done',
            true
          );
          emitStage2Progress(`Discovered ${fixtures.length.toLocaleString()} upcoming fixtures...`);
          return fixtures;
        })
          .catch((err: any) => {
            if (this.isTerminated(jobId)) return [] as Fixture[];
            laneMelbetPct = 100;
            logSyncError('ERROR', 'SCRAPER', 'Stage 2 Melbet Schedule Lane', err);
            this.recordStepAction(
              jobId,
              2,
              'lane-melbet-sched',
              'Melbet schedule lane returned partial results',
              'warn',
              true
            );
            return db.getUpcomingFixtures({ skipSort: true });
          })
          .finally(() => melbetSchedScope.cleanup());

        const laneFlashscore = this.runStepWithTimeout(jobId, 'Flashscore discovery & 7d history', 910_000, async () => {
          const fsUpcoming = await flashscoreScraperService.syncUpcomingFlashscoreMatches({
            shouldStop: () => this.isTerminated(jobId),
          });
          flashscoreUpcoming = fsUpcoming.fixtures;
          laneFsPct = 40;
          emitStage2Progress(`Flashscore schedules synced (${fsUpcoming.count.toLocaleString()} upcoming); fetching 7-day incremental results...`);
          if (this.isTerminated(jobId)) return 0;

          const histRes = await flashscoreScraperService.syncHistoricalData(7, false, {
            skipUpcomingRefresh: true,
            skipStandings: true,
            shouldStop: () => this.isTerminated(jobId),
          });
          historicalMatchesCount = histRes.matchesCount;
          laneFsPct = 100;
          this.recordStepAction(
            jobId,
            2,
            'lane-fs-sched',
            `Flashscore 7d history: ${histRes.matchesCount.toLocaleString()} matches indexed`,
            'done',
            true
          );
          emitStage2Progress(`History synced (${histRes.matchesCount.toLocaleString()} matches)...`);
          return histRes.matchesCount;
        }).catch((err: any) => {
          if (this.isTerminated(jobId)) return 0;
          laneFsPct = 100;
          const fallbackHist = db.getStatsSummary().totalMatches;
          historicalMatchesCount = fallbackHist;
          logSyncError('ERROR', 'SCRAPER', 'Stage 2 Flashscore Discovery/History Lane', err, { fallbackHist });
          this.recordStepAction(
            jobId,
            2,
            'lane-fs-sched',
            `Partial history fallback (${fallbackHist.toLocaleString()} stored matches retained)`,
            'warn',
            true
          );
          return fallbackHist;
        });

        const [melbetSettled] = await Promise.allSettled([laneMelbet, laneFlashscore]);
        if (melbetSettled.status === 'fulfilled' && Array.isArray(melbetSettled.value) && melbetSettled.value.length > 0) {
          upcoming = melbetSettled.value;
        } else if (upcoming.length === 0) {
          upcoming = db.getUpcomingFixtures({ skipSort: true });
        }

        // --- Melbet availability gate (end of Stage 2) ---
        // Stage 1 fetched ALL upcoming matches from Flashscore; Stage 2
        // compares each to the Melbet slate. A match is available when
        // Melbet lists it (team names + UTC kickoff date, same cleanStr
        // keying the odds prefetch uses). The join is pure in-memory over
        // the two slates above — no extra Melbet requests, and the result
        // is cached in the snapshot for this run. Matches not on Melbet
        // are saved as fs_ rows so they stay listed without a prediction,
        // and only the available set flows into backfill (below) and
        // Stages 3/4. If the Melbet check itself failed (down / feed
        // error / timeout), the gate falls back to scraping all matches
        // for this run instead of silently skipping everything.
        const melbetHealth = melbetOddsService.getLastMelbetScrapeHealth();
        if (flashscoreUpcoming.length > 0) {
          const gate = matchFixturesToMelbet(flashscoreUpcoming, upcoming, {
            melbetHealthy: melbetHealth.healthy,
          });
          flashscoreUpcomingCount = flashscoreUpcoming.length;
          melbetAvailableCount = gate.availableFlashscore.length;
          melbetSkippedCount = gate.notAvailable.length;
          melbetFallbackUsed = gate.fallbackUsed;
          melbetGateActive = !gate.fallbackUsed;
          availableFixtureIds = new Set(gate.availableMelbet.map((f) => f.id));
          upcoming = gate.availableMelbet;
          try {
            db.setAppSettingJson(
              MELBET_AVAILABILITY_SETTING_KEY,
              buildMelbetAvailabilitySnapshot(gate, flashscoreUpcoming.length)
            );
          } catch {}
          if (gate.notAvailable.length > 0) {
            try {
              await db.saveUpcomingFixtures(gate.notAvailable);
            } catch (saveErr: any) {
              logSyncError('WARN', 'DATABASE', 'Stage 2 Save Non-Melbet Fixtures', saveErr, {
                count: gate.notAvailable.length,
              });
            }
          }
          const funnelMsg = `Melbet availability gate: ${flashscoreUpcomingCount.toLocaleString()} Flashscore upcoming · ${melbetAvailableCount.toLocaleString()} on Melbet · ${melbetSkippedCount.toLocaleString()} not on Melbet (listed, not scraped)${gate.fallbackUsed ? ' · Melbet check FAILED — falling back to scraping all matches' : ''}`;
          loggerService.addLog({
            level: gate.fallbackUsed ? 'WARN' : 'SUCCESS',
            category: 'SCRAPER',
            source: 'MelbetAvailabilityGate',
            message: funnelMsg,
            details: {
              jobId,
              flashscoreUpcomingCount,
              melbetAvailableCount,
              melbetSkippedCount,
              melbetHealthy: melbetHealth.healthy,
              melbetScrapeAt: melbetHealth.at ? new Date(melbetHealth.at).toISOString() : null,
              fallbackUsed: gate.fallbackUsed,
            },
          });
          this.recordStepAction(
            jobId,
            2,
            'melbet-gate',
            `Melbet gate: ${melbetAvailableCount.toLocaleString()}/${flashscoreUpcomingCount.toLocaleString()} upcoming on Melbet (${melbetSkippedCount.toLocaleString()} listed without scraping)${gate.fallbackUsed ? ' — Melbet check failed, scraping all' : ''}`,
            gate.fallbackUsed ? 'warn' : 'done',
            true
          );
          this.updateProgress(jobId, {
            progress: 37,
            stepIndex: 2,
            totalSteps: totalStages,
            upcomingCount: upcoming.length,
            matchesCount: historicalMatchesCount,
            flashscoreUpcomingCount,
            melbetAvailableCount,
            melbetSkippedCount,
            melbetAvailabilityFallback: melbetFallbackUsed,
          });
        } else {
          // Flashscore lane produced nothing (Flashscore down or empty
          // slate): keep the previous behaviour — the Melbet slate as-is,
          // ungated — so a Flashscore outage does not empty the sync.
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'MelbetAvailabilityGate',
            message: `Melbet availability gate skipped: Flashscore discovery returned 0 upcoming fixtures; using Melbet slate (${upcoming.length} fixtures) as-is`,
            details: { jobId, melbetCount: upcoming.length },
          });
          this.recordStepAction(
            jobId,
            2,
            'melbet-gate',
            'Melbet gate skipped (no Flashscore slate); using Melbet slate as-is',
            'warn',
            true
          );
        }

        if (this.isTerminated(jobId)) return;

        // Post-discovery league registry alignment & targeted under-covered league backfill
        if (isSqliteEnabled() && isScrapingEnabled() && upcoming.length > 0) {
          this.recordStepAction(
            jobId,
            2,
            'align-backfill',
            'Aligning league registry & backfilling under-covered active leagues',
            'running',
            true
          );
          this.updateProgress(jobId, {
            progress: 38,
            stepIndex: 2,
            totalSteps: totalStages,
            upcomingCount: upcoming.length,
            matchesCount: historicalMatchesCount,
            currentStep: 'Aligning league registry & backfilling active league archives...',
          });

          try {
            flashscoreScraperService.seedAndSyncLeagueRegistry(upcoming);
          } catch (seedErr: any) {
            logSyncError('WARN', 'DATABASE', 'Stage 2 Registry Seed', seedErr);
          }

          const alignTask = (async () => {
            try {
              const regByCode = new Map(
                db.getLeagueRegistryAll().map((r) => [r.leagueCode.toLowerCase(), r])
              );
              const leagueStats = new Map<
                string,
                { code: string; name: string; total: number; aligned: number; pop: number }
              >();
              for (const f of upcoming) {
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
              const lowAlignment = Array.from(leagueStats.values())
                .filter((l) => l.total > 0 && l.aligned / l.total < 0.35)
                .sort((a, b) => b.total - a.total || b.pop - a.pop);
              // No per-run league cap (was top 22/30): every low-alignment
              // league is attempted, bounded only by the safety deadline below.

              const alignDeadline = Date.now() + 120_000;
              for (let i = 0; i < lowAlignment.length; i += 4) {
                if (this.isTerminated(jobId) || Date.now() >= alignDeadline) break;
                await Promise.allSettled(
                  lowAlignment.slice(i, i + 4).map(async (item) => {
                    if (this.isTerminated(jobId) || Date.now() >= alignDeadline) return;
                    const reg = regByCode.get(item.code);
                    const path =
                      reg?.flashscoreUrl ||
                      (await flashscoreScraperService.discoverFlashscoreTournamentPath(
                        reg?.country,
                        reg?.leagueName || item.name,
                        item.code
                      )) ||
                      undefined;
                    if (path) {
                      await flashscoreScraperService
                        .scrapeLeagueUpcomingFixtures(path, item.code, reg?.leagueName || item.name, reg?.country)
                        .catch((alignItemErr: any) => {
                          logSyncError('WARN', 'SCRAPER', `Stage 2 League Alignment (${item.code})`, alignItemErr, { path });
                          return { scrapedCount: 0, scheduledMatchIds: [] };
                        });
                    }
                  })
                );
              }
            } catch (alignErr: any) {
              logSyncError('WARN', 'SCRAPER', 'Stage 2 League Alignment Task', alignErr);
            }
          })();

          // No maxLeagues cap and no 70s/85s backfill deadline: the service
          // ranks thin archives by deficit and rotates a persisted cursor so
          // leagues beyond the old top-32/42 cut are reached on later syncs.
          // The 20-min deadline below is a safety watchdog only, and the
          // step timeout sits above it.
          const backfillTask = this.runStepWithTimeout(
            jobId,
            'Active league archive backfill',
            25 * 60 * 1000,
            () =>
              flashscoreScraperService.syncHistoricalArchivesForUpcomingLeagues(upcoming, {
                minHistoricalThreshold: 50,
                maxSeasons: 2,
                deadlineMs: 20 * 60 * 1000,
                shouldStop: () => this.isTerminated(jobId),
              })
          ).catch((bfErr: any) => {
            logSyncError('ERROR', 'SCRAPER', 'Stage 2 Archive Backfill', bfErr);
            return { leaguesAttempted: 0, matchesInserted: 0 };
          });

          const [, bfSettled] = await Promise.allSettled([alignTask, backfillTask]);
          const bfRes = bfSettled.status === 'fulfilled' ? bfSettled.value : { leaguesAttempted: 0, matchesInserted: 0 };
          historicalMatchesCount += bfRes.matchesInserted;
          this.recordStepAction(
            jobId,
            2,
            'align-backfill',
            `Aligned registry & backfilled ${bfRes.matchesInserted.toLocaleString()} matches (${bfRes.leaguesAttempted} leagues)`,
            'done',
            true
          );
        }

        this.updateProgress(jobId, {
          progress: 44,
          stepIndex: 2,
          totalSteps: totalStages,
          upcomingCount: upcoming.length,
          matchesCount: historicalMatchesCount,
          flashscoreUpcomingCount,
          melbetAvailableCount,
          melbetSkippedCount,
          melbetAvailabilityFallback: melbetFallbackUsed,
        });
        this.setStepStatus(jobId, 2, 'done');
        trimTransientMemory();
      }

      if (this.isTerminated(jobId)) return;

      // =========================================================================
      // STAGE 3 (44% -> 82%): Enrich Odds, Context & Standings (Parallel Origins)
      // Lane A: Melbet all-market odds (with soft-cooldown breaker + batched writes)
      // Lane B: Flashscore serialized (Standings -> H2H -> Shots -> Live)
      // =========================================================================
      let oddsCaptured = 0;
      let standingsSaved = 0;
      let h2hHydrated = 0;
      let shotsEnriched = 0;
      let liveScores: LiveScore[] = [];

      if (!shouldSkipStep(3)) {
        this.updateProgress(jobId, {
          progress: 46,
          stepIndex: 3,
          totalSteps: totalStages,
          upcomingCount: upcoming.length,
          currentStep: 'Enriching Melbet odds & Flashscore context in parallel...',
        });

        let melbetLaneFrac = 0;
        let fsLaneFrac = 0;
        const laneSummaries = {
          melbet: 'starting',
          fs: 'standings',
        };
        const emitStage3Progress = () => {
          if (this.isTerminated(jobId)) return;
          const pct = Math.min(82, Math.round(44 + (melbetLaneFrac * 0.45 + fsLaneFrac * 0.55) * 38));
          this.updateProgress(jobId, {
            progress: pct,
            stepIndex: 3,
            totalSteps: totalStages,
            oddsCount: oddsCaptured,
            standingsCount: standingsSaved,
            h2hCount: h2hHydrated,
            shotsCount: shotsEnriched,
            livePredictionsCount: liveScores.length,
            currentStep: `Odds ${laneSummaries.melbet} · Context ${laneSummaries.fs}`,
          });
        };

        // Lane A: Melbet Odds — budget is the remaining 90-min job watchdog
        // minus a Stage 4 reserve (see computeFullSyncOddsLaneTimeoutMs).
        // Odds-cap-347 fix: the old N x 400 ms cap truncated odds at
        // ~1/3 of the set — a per-fixture GetGameZip costs ~2.3 s once
        // the top-listing preload is exhausted, and that preload only
        // covers today's games (verified live: the Get1x2_VZip top
        // listing returned ~50 games, all kicking off within hours;
        // GetChampZip carries no odds at all). The lane now gets up to
        // N x 2 s, still bounded by the watchdog minus a realistic
        // Stage 4 reserve. The second odds pass below already used the
        // remaining-budget pattern and now inherits the new reserve.
        const reserveForStage4Ms = fullSyncStage4ReserveMs(upcoming.length);
        const melbetTimeoutMs = computeFullSyncOddsLaneTimeoutMs(upcoming.length, job.startTime);
        const melbetScope = createScopedController(
          Math.max(40_000, melbetTimeoutMs - 5_000),
          'Stage 3 Melbet odds budget reached'
        );

        this.recordStepAction(
          jobId,
          3,
          'melbet-odds',
          `Melbet odds: scanning ${upcoming.length.toLocaleString()} upcoming matches`,
          'running',
          true
        );

        const laneMelbetOdds = this.runStepWithTimeout(
          jobId,
          'Melbet market odds prefetch',
          melbetTimeoutMs,
          () =>
            melbetOddsService.prefetchOddsForUpcomingFixtures(
              upcoming,
              0,
              runtimeConstraints.scraperMaxConcurrency,
              (processed, total, fetchedCount) => {
                if (this.isTerminated(jobId)) return;
                oddsCaptured = fetchedCount;
                melbetLaneFrac = total > 0 ? Math.min(1, processed / total) : 1;
                laneSummaries.melbet = `${fetchedCount}/${processed}`;
                this.recordStepAction(
                  jobId,
                  3,
                  'melbet-odds',
                  `Melbet odds: ${processed}/${total} checked (${fetchedCount} captured)`,
                  'running'
                );
                emitStage3Progress();
              },
              {
                forceRefreshAll: isResetMode,
                skipPredictionSync: true,
                shouldStop: () => this.isTerminated(jobId) || Date.now() >= melbetScope.deadlineMs,
                signal: melbetScope.controller.signal,
              }
            )
        )
          .then((count) => {
            oddsCaptured = Math.max(oddsCaptured, count);
            melbetLaneFrac = 1;
            laneSummaries.melbet = `${oddsCaptured} saved`;
            this.recordStepAction(
              jobId,
              3,
              'melbet-odds',
              `Melbet odds complete (${oddsCaptured.toLocaleString()} captured)`,
              'done',
              true
            );
            emitStage3Progress();
          })
          .catch((oddsErr: any) => {
            if (this.isTerminated(jobId)) return;
            melbetLaneFrac = 1;
            laneSummaries.melbet = `${oddsCaptured} partial`;
            logSyncError('ERROR', 'SCRAPER', 'Stage 3 Melbet Odds Lane', oddsErr, { oddsCaptured });
            this.recordStepAction(
              jobId,
              3,
              'melbet-odds',
              `Melbet odds partial pass (${oddsCaptured.toLocaleString()} captured before cap)`,
              'warn',
              true
            );
            emitStage3Progress();
          })
          .finally(() => melbetScope.cleanup());

        // Lane B: Flashscore serialized sub-pipeline (prevents origin 429s)
        const laneFlashscoreEnrich = (async () => {
          // B1. League Standings (0 -> 0.35) with abort signal + circuit breaker + fresh skip.
          // The 20-min timeout is a safety watchdog only (was an 80s/115s
          // hard cap); no maxHtmlTargets is passed any more, so
          // syncAllCatalogStandings rotates HTML-only targets across syncs
          // via a persisted cursor instead of stopping at 24/50.
          // Melbet gate: standings are league-level, so gate them by the
          // leagues of Melbet-available matches; ungated runs keep the
          // previous all-catalog behaviour.
          const availableLeagueCodes = melbetGateActive
            ? new Set(
                upcoming
                  .map((f) => cleanStr(f.league || '').toLowerCase())
                  .filter((c) => Boolean(c))
              )
            : undefined;
          if (!this.isTerminated(jobId)) {
            const standingsSoftTimeoutMs = 20 * 60 * 1000;
            const standingsScope = createScopedController(
              standingsSoftTimeoutMs,
              'Standings sync deadline reached'
            );
            this.recordStepAction(jobId, 3, 'standings', 'Syncing league standings tables', 'running', true);
            const standRes = await this.runStepWithTimeout(
              jobId,
              'All-catalog standings sync',
              standingsSoftTimeoutMs + 5_000,
              () =>
                flashscoreScraperService.syncAllCatalogStandings(
                  (processed, total, saved) => {
                    if (this.isTerminated(jobId)) return;
                    standingsSaved = saved;
                    fsLaneFrac = total > 0 ? Math.min(0.35, (processed / total) * 0.35) : 0.35;
                    laneSummaries.fs = `standings ${saved}/${processed}`;
                    this.recordStepAction(
                      jobId,
                      3,
                      'standings',
                      `Standings: ${processed}/${total} checked (${saved} saved)`,
                      'running'
                    );
                    emitStage3Progress();
                  },
                  {
                    shouldStop: () =>
                      this.isTerminated(jobId) || Date.now() >= standingsScope.deadlineMs,
                    signal: standingsScope.controller.signal,
                    deadlineMs: standingsScope.deadlineMs,
                    skipFreshMs: options.resetDatabase ? 0 : 6 * 3600_000,
                    ...(availableLeagueCodes ? { onlyLeagueCodes: availableLeagueCodes } : {}),
                  }
                )
            )
              .catch((err: any) => {
                if (this.isTerminated(jobId)) {
                  return { totalAttempted: 0, savedCount: 0, skippedFresh: 0, aborted: true, circuitBroken: false };
                }
                logSyncError('ERROR', 'SCRAPER', 'Stage 3 League Standings', err, { standingsSaved });
                return {
                  totalAttempted: 0,
                  savedCount: standingsSaved,
                  skippedFresh: 0,
                  aborted: true,
                  circuitBroken: false,
                };
              })
              .finally(() => standingsScope.cleanup());

            standingsSaved = standRes.savedCount;
            fsLaneFrac = 0.35;
            const standPartial = Boolean(standRes.aborted || standRes.circuitBroken);
            const standFreshSuffix =
              standRes.skippedFresh && standRes.skippedFresh > 0
                ? `, ${standRes.skippedFresh} fresh`
                : '';
            const standStatusSuffix = standRes.circuitBroken
              ? ' (paused: rate limited)'
              : standRes.aborted
              ? ' (cap reached)'
              : '';
            this.recordStepAction(
              jobId,
              3,
              'standings',
              `Standings: ${standRes.savedCount} tables saved (${standRes.totalAttempted} checked${standFreshSuffix})${standStatusSuffix}`,
              standPartial ? 'warn' : 'done',
              true
            );
            emitStage3Progress();
          }

          // B1.5. ESPN standings + history backfill — after Flashscore
          // standings (ESPN only fills leagues Flashscore left thin) and
          // before H2H, so the backfilled history is already in
          // historical_matches when H2H is derived from it. Same
          // Melbet-gated league set as standings; 10-min watchdog; never
          // fails the sync (errors are logged, step reports warn/done).
          if (!this.isTerminated(jobId)) {
            this.recordStepAction(jobId, 3, 'espn', 'ESPN standings & history backfill', 'running', true);
            const espnSoftTimeoutMs = 10 * 60 * 1000;
            const espnScope = createScopedController(espnSoftTimeoutMs, 'ESPN sync deadline reached');
            const espnRes = await this.runStepWithTimeout(
              jobId,
              'ESPN standings & history',
              espnSoftTimeoutMs + 5_000,
              () =>
                syncEspnLeagues({
                  upcoming,
                  ...(availableLeagueCodes ? { onlyLeagueCodes: availableLeagueCodes } : {}),
                  shouldStop: () => this.isTerminated(jobId) || Date.now() >= espnScope.deadlineMs,
                  deadlineAtMs: espnScope.deadlineMs,
                })
            )
              .catch((err: any) => {
                if (this.isTerminated(jobId)) {
                  return {
                    leaguesAttempted: 0,
                    standingsSaved: 0,
                    standingsSkippedFresh: 0,
                    historyInserted: 0,
                    historySkippedFresh: 0,
                    skippedUnavailable: 0,
                    errors: [] as string[],
                  };
                }
                logSyncError('ERROR', 'SCRAPER', 'Stage 3 ESPN Sync', err, {});
                return {
                  leaguesAttempted: 0,
                  standingsSaved: 0,
                  standingsSkippedFresh: 0,
                  historyInserted: 0,
                  historySkippedFresh: 0,
                  skippedUnavailable: 0,
                  errors: [String(err?.message || err)],
                };
              })
              .finally(() => espnScope.cleanup());
            this.recordStepAction(
              jobId,
              3,
              'espn',
              `ESPN: ${espnRes.standingsSaved} standings saved, ${espnRes.historyInserted} history matches (${espnRes.leaguesAttempted} leagues)`,
              espnRes.errors.length > 0 ? 'warn' : 'done',
              true
            );
            laneSummaries.fs = `espn ${espnRes.standingsSaved}s/${espnRes.historyInserted}h`;
            emitStage3Progress();
          }

          // B2. H2H & Recent Form (0.35 -> 0.65) — no fixture cap (was 450
          // priority fixtures) and a 20-min safety watchdog (was 90s), so
          // H2H is prefetched for all upcoming fixtures.
          if (!this.isTerminated(jobId)) {
            laneSummaries.fs = 'H2H & form';
            this.recordStepAction(jobId, 3, 'h2h', `Hydrating H2H & form (all ${upcoming.length.toLocaleString()} upcoming matches)`, 'running', true);
            h2hHydrated = await this.runStepWithTimeout(
              jobId,
              'H2H prefetch',
              20 * 60 * 1000,
              () =>
                flashscoreScraperService.prefetchH2HForUpcomingFixtures(
                  upcoming,
                  0,
                  runtimeConstraints.isLowMemoryMode ? 4 : 6,
                  () => this.isTerminated(jobId)
                )
            ).catch((err: any) => {
              if (this.isTerminated(jobId)) return 0;
              logSyncError('ERROR', 'SCRAPER', 'Stage 3 H2H Prefetch', err, { h2hHydrated });
              return 0;
            });
            fsLaneFrac = 0.65;
            this.recordStepAction(
              jobId,
              3,
              'h2h',
              `H2H & recent form updated (${h2hHydrated.toLocaleString()} hydrated)`,
              'done',
              true
            );
            emitStage3Progress();
          }

          // B3. Shot Telemetry (0.65 -> 0.95) with abort signal + worker pool + circuit breaker.
          // No team cap (was 40/70) and no fixture-window cap; the 10-min
          // timeout is a safety watchdog only (was 30s/38s).
          if (!this.isTerminated(jobId)) {
            laneSummaries.fs = 'shots';
            const shotSoftTimeoutMs = 10 * 60 * 1000;
            const shotScope = createScopedController(shotSoftTimeoutMs, 'Shot telemetry deadline reached');
            let shotMeta = {
              enriched: 0,
              processed: 0,
              total: 0,
              aborted: false,
              circuitBroken: false,
            };
            this.recordStepAction(jobId, 3, 'shots', 'Enriching recent shot & corner telemetry', 'running', true);
            shotsEnriched = await this.runStepWithTimeout(
              jobId,
              'Shot statistics enrichment',
              shotSoftTimeoutMs + 5_000,
              () =>
                flashscoreScraperService.enrichHistoricalShotStatsForUpcomingTeams(
                  upcoming,
                  0,
                  runtimeConstraints.scraperMaxConcurrency,
                  {
                    fixtureWindowLimit: 0,
                    shouldStop: () => this.isTerminated(jobId) || Date.now() >= shotScope.deadlineMs,
                    signal: shotScope.controller.signal,
                    deadlineMs: shotScope.deadlineMs,
                    onProgress: (processed, total, enriched) => {
                      if (this.isTerminated(jobId)) return;
                      shotsEnriched = enriched;
                      fsLaneFrac = total > 0 ? Math.min(0.95, 0.8 + (processed / total) * 0.15) : 0.95;
                      laneSummaries.fs = `shots ${enriched}/${processed}`;
                      this.recordStepAction(
                        jobId,
                        3,
                        'shots',
                        `Shot telemetry: ${processed}/${total} feeds (${enriched} enriched)`,
                        'running'
                      );
                      emitStage3Progress();
                    },
                    onComplete: (meta) => {
                      shotMeta = meta;
                    },
                  }
                )
            )
              .catch((shotErr: any) => {
                shotMeta.aborted = true;
                logSyncError('ERROR', 'SCRAPER', 'Stage 3 Shot Telemetry', shotErr, { shotsEnriched, shotMeta });
                return shotsEnriched;
              })
              .finally(() => shotScope.cleanup());

            fsLaneFrac = 0.95;
            const shotPartial = Boolean(shotMeta.aborted || shotMeta.circuitBroken);
            const shotStatusSuffix = shotMeta.circuitBroken
              ? ' (paused: rate limited)'
              : shotMeta.aborted
              ? ' (cap reached)'
              : '';
            this.recordStepAction(
              jobId,
              3,
              'shots',
              `Shot telemetry enriched (${shotsEnriched.toLocaleString()} feeds)${shotStatusSuffix}`,
              shotPartial ? 'warn' : 'done',
              true
            );
            emitStage3Progress();
          }

          // B5. Live Scores Snapshot (0.95 -> 1.0)
          if (!this.isTerminated(jobId)) {
            laneSummaries.fs = 'live scores';
            liveScores = await this.runStepWithTimeout(
              jobId,
              'Live scores scrape',
              60_000,
              () => flashscoreScraperService.getLiveScores()
            ).catch((liveErr: any) => {
              logSyncError('ERROR', 'SCRAPER', 'Stage 3 Live Scores Scrape', liveErr);
              return [];
            });
            fsLaneFrac = 1;
            laneSummaries.fs = `${liveScores.length} live`;
            emitStage3Progress();
          }
        })();

        await Promise.allSettled([laneMelbetOdds, laneFlashscoreEnrich]);
        if (this.isTerminated(jobId)) return;

        // Second cheap odds pass, before Stage 4 gates on the data:
        // prefetchOddsForUpcomingFixtures only processes fixtures still
        // missing/expired Melbet odds, so re-running it over the
        // still-odds-less subset retries whatever the first lane missed
        // (scope abort, transient failure). No gate-failure list is
        // reachable here — recalculateUpcomingFromDbInChunks returns only
        // skippedCount, not fixture ids — so "still missing odds" is the
        // proxy for "failed the gate for want of odds".
        if (isSqliteEnabled() && upcoming.length > 0) {
          try {
            const oddsFixtureIds = db.getMelbetOddsFixtureIds(upcoming.map((f) => f.id));
            const stillMissingOdds = upcoming.filter((f) => {
              const cid = cleanFixtureId(f.id);
              return !(
                oddsFixtureIds.has(cid) ||
                oddsFixtureIds.has(f.id) ||
                f.marketOdds?.provider === 'MELBET'
              );
            });
            if (stillMissingOdds.length > 0) {
              const secondPassBudgetMs = Math.max(
                45_000,
                job.startTime + FULL_SYNC_MAX_DURATION_MS - Date.now() - reserveForStage4Ms
              );
              const secondScope = createScopedController(
                Math.max(40_000, secondPassBudgetMs - 5_000),
                'Stage 3 Melbet odds second pass budget reached'
              );
              try {
                const secondCount = await this.runStepWithTimeout(
                  jobId,
                  'Melbet market odds second pass',
                  secondPassBudgetMs,
                  () =>
                    melbetOddsService.prefetchOddsForUpcomingFixtures(
                      stillMissingOdds,
                      0,
                      runtimeConstraints.scraperMaxConcurrency,
                      undefined,
                      {
                        forceRefreshAll: isResetMode,
                        skipPredictionSync: true,
                        shouldStop: () =>
                          this.isTerminated(jobId) || Date.now() >= secondScope.deadlineMs,
                        signal: secondScope.controller.signal,
                      }
                    )
                );
                oddsCaptured += secondCount;
                this.recordStepAction(
                  jobId,
                  3,
                  'melbet-odds',
                  `Melbet odds second pass: ${stillMissingOdds.length} still missing, ${secondCount} more captured (${oddsCaptured} total)`,
                  'done',
                  true
                );
              } finally {
                secondScope.cleanup();
              }
            }
          } catch (secondOddsErr: any) {
            logSyncError('WARN', 'SCRAPER', 'Stage 3 Melbet Odds Second Pass', secondOddsErr, {
              oddsCaptured,
            });
          }
        }

        this.updateProgress(jobId, {
          progress: 82,
          stepIndex: 3,
          totalSteps: totalStages,
          oddsCount: oddsCaptured,
          standingsCount: standingsSaved,
          h2hCount: h2hHydrated,
          shotsCount: shotsEnriched,
          livePredictionsCount: liveScores.length,
        });
        this.setStepStatus(jobId, 3, 'done');
        await new Promise<void>((resolve) => setImmediate(resolve));
        trimTransientMemory();
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else {
        liveScores = await this.runStepWithTimeout(
          jobId,
          'Live scores scrape',
          60_000,
          () => flashscoreScraperService.getLiveScores()
        ).catch((liveErr: any) => {
          logSyncError('WARN', 'SCRAPER', 'Stage 3 Live Scores Scrape (Skipped)', liveErr);
          return [];
        });
      }

      if (this.isTerminated(jobId)) return;

      // =========================================================================
      // STAGE 4 (82% -> 100%): Calibrate, Predict & Index
      // =========================================================================
      const upcomingTotal = upcoming.length || db.getUpcomingFixturesCount();
      let liveEnrichedCount = 0;
      let calculatedPredictionsCount = 0;

      const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

      if (!shouldSkipStep(4)) {
        this.updateProgress(jobId, {
          progress: 84,
          stepIndex: 4,
          totalSteps: totalStages,
          upcomingCount: upcomingTotal,
          currentStep: 'Persisting live scores & refreshing calibration profile...',
        });
        // Flush Stage 4 transition to HTTP status polling before any synchronous DB/CPU work
        await yieldToEventLoop();

        if (liveScores && liveScores.length > 0) {
          const enrichedLive = attachPredictionsToLiveScores(liveScores);
          await db.saveUpcomingFixtures(enrichedLive);
          liveEnrichedCount = enrichedLive.length;
        }
        this.recordStepAction(
          jobId,
          4,
          'live-commit',
          `Live scores synced (${liveEnrichedCount.toLocaleString()} active matches)`,
          'done',
          true
        );
        await yieldToEventLoop();

        if (this.isTerminated(jobId)) return;

        // Release Stage 2/3 upcoming fixture array before loading historical universe & running calibration
        upcoming.length = 0;

        let stage4Matches: Awaited<ReturnType<typeof ServerEngine.ensureVolatilitiesAndRulesFresh>>['allMatches'] | undefined;
        let stage4VolRecords: Awaited<ReturnType<typeof ServerEngine.ensureVolatilitiesAndRulesFresh>>['volatilityRecords'] | undefined;
        let stage4LeagueRules: Awaited<ReturnType<typeof ServerEngine.ensureVolatilitiesAndRulesFresh>>['leagueRules'] | undefined;
        let stage4CalProfile: Awaited<ReturnType<typeof ServerEngine.ensureCalibrationProfileFreshAsync>> | undefined;

        if (isSqliteEnabled()) {
          trimTransientMemory(true);
          await yieldToEventLoop();
          this.recordStepAction(
            jobId,
            4,
            'calibration',
            'Settling finished results, updating volatilities, rules & calibration',
            'running',
            true
          );
          this.updateProgress(jobId, {
            progress: 85,
            stepIndex: 4,
            totalSteps: totalStages,
            upcomingCount: upcomingTotal,
            currentStep: 'Settling finished results & refreshing calibration profile...',
          });
          await yieldToEventLoop();
          try {
            await predictionsDb.reconcileStaleMatches(true);
          } catch (err: any) {
            logSyncError('WARN', 'DATABASE', 'Stage 4 Reconcile Stale Matches', err);
          }
          await yieldToEventLoop();
          if (this.isTerminated(jobId)) return;
          try {
            this.recordStepAction(
              jobId,
              4,
              'calibration',
              'Updating league volatilities & learned league rules...',
              'running'
            );
            await yieldToEventLoop();
            const freshVol = ServerEngine.ensureVolatilitiesAndRulesFresh();
            stage4Matches = freshVol.allMatches;
            stage4VolRecords = freshVol.volatilityRecords;
            stage4LeagueRules = freshVol.leagueRules;
            await yieldToEventLoop();
            this.recordStepAction(
              jobId,
              4,
              'calibration',
              'Refreshing probability calibration profile...',
              'running'
            );
            await yieldToEventLoop();
            stage4CalProfile = await this.runStepWithTimeout(
              jobId,
              'Probability calibration',
              600_000,
              () =>
                ServerEngine.ensureCalibrationProfileFreshAsync(freshVol.allMatches, {
                  onProgress: (text) => {
                    if (this.isTerminated(jobId)) return;
                    this.recordStepAction(jobId, 4, 'calibration', text, 'running');
                    this.touchHeartbeat(jobId);
                  },
                  shouldCancel: () => this.isTerminated(jobId),
                })
            );
          } catch (err: any) {
            logSyncError('WARN', 'ENGINE', 'Stage 4 Volatilities & Calibration', err);
          }
          await yieldToEventLoop();
          if (this.isTerminated(jobId)) return;
          try {
            leaguePerformanceDb.recomputeAndPersistRankings();
          } catch (err: any) {
            logSyncError('WARN', 'DATABASE', 'Stage 4 League Rankings', err);
          }
          await yieldToEventLoop();
          trimTransientMemory(false);
          this.recordStepAction(
            jobId,
            4,
            'calibration',
            'Volatilities, league rules, calibration & rankings updated',
            'done',
            true
          );
          await yieldToEventLoop();
        }

        if (options.autoCalculatePredictions !== false && isSqliteEnabled() && !this.isTerminated(jobId)) {
          let unpredictedUpcoming = getUnstartedUpcomingFixturesForPrediction();
          await yieldToEventLoop();
          // Melbet gate: predict only matches on Melbet. Fixtures outside
          // the gate keep their rows (listed without a prediction); a match
          // that was available before and is not now keeps its last
          // prediction marked stale per the engine's stale-prediction rule
          // (Fix 7: stale on the 1st consecutive miss, removed on the 2nd).
          // The 70% data-availability gate still runs inside the engine on
          // the Melbet-available subset — a Melbet match without enough
          // history is skipped by the 70% gate, not by this check.
          let melbetGatedOutCount = 0;
          let melbetStaleKeptCount = 0;
          let melbetStaleRemovedCount = 0;
          if (melbetGateActive) {
            const gatedOut = unpredictedUpcoming.filter(
              (f) =>
                !availableFixtureIds.has(f.id) &&
                !(cleanFixtureId(f.id) && availableFixtureIds.has(cleanFixtureId(f.id)))
            );
            melbetGatedOutCount = gatedOut.length;
            if (gatedOut.length > 0) {
              unpredictedUpcoming = unpredictedUpcoming.filter(
                (f) =>
                  availableFixtureIds.has(f.id) ||
                  Boolean(cleanFixtureId(f.id) && availableFixtureIds.has(cleanFixtureId(f.id)))
              );
              const withPred = gatedOut.filter(
                (f) => Boolean((f as any)._hasExistingPrediction) || f.prediction !== undefined
              );
              if (withPred.length > 0) {
                try {
                  const existingMap = predictionsDb.getPredictionsByIds(withPred.map((f) => f.id));
                  const toKeepStale: Fixture[] = [];
                  const toDelete: string[] = [];
                  for (const f of withPred) {
                    const existing =
                      existingMap.get(f.id) ??
                      (cleanFixtureId(f.id) ? existingMap.get(cleanFixtureId(f.id)) : undefined);
                    if (!existing?.prediction) continue;
                    const prevStreak = existing.prediction.gateFailStreak ?? 0;
                    if (prevStreak < 1) {
                      existing.prediction.stalePrediction = true;
                      existing.prediction.gateFailStreak = prevStreak + 1;
                      toKeepStale.push(existing);
                    } else {
                      toDelete.push(f.id);
                    }
                  }
                  if (toKeepStale.length > 0) {
                    predictionsDb.savePredictionsSync(toKeepStale, { quiet: true });
                    melbetStaleKeptCount = toKeepStale.length;
                  }
                  if (toDelete.length > 0) {
                    // Fix 6 (coverage 745/1495) — a match that dropped off
                    // Melbet keeps its prediction while its hydration tasks
                    // are still pending; only delete once the data has
                    // actually arrived and the gate still fails.
                    const pendingHydration = db.getFixturesWithPendingHydration(toDelete);
                    const deletable = toDelete.filter((id) => !pendingHydration.has(id));
                    if (deletable.length > 0) {
                      predictionsDb.removePredictionsSync(deletable);
                      db.clearPredictionsOnUpcomingFixtures(deletable);
                      melbetStaleRemovedCount = deletable.length;
                    }
                  }
                } catch (staleErr: any) {
                  logSyncError('WARN', 'PREDICTION', 'Stage 4 Melbet Stale Marking', staleErr, {
                    gatedOut: withPred.length,
                  });
                }
              }
              loggerService.addLog({
                level: 'INFO',
                category: 'PREDICTION',
                source: 'MelbetAvailabilityGate',
                message: `Melbet gate: ${melbetGatedOutCount} upcoming fixtures not on Melbet excluded from prediction (${melbetStaleKeptCount} kept stale, ${melbetStaleRemovedCount} removed after 2nd consecutive miss)`,
                details: {
                  jobId,
                  melbetGatedOutCount,
                  melbetStaleKeptCount,
                  melbetStaleRemovedCount,
                },
              });
              this.recordStepAction(
                jobId,
                4,
                'melbet-gate',
                `Melbet gate: ${melbetGatedOutCount} fixtures not on Melbet excluded from prediction`,
                'done',
                true
              );
            }
          }
          if (unpredictedUpcoming.length > 0) {
            this.updateProgress(jobId, {
              progress: 87,
              stepIndex: 4,
              totalSteps: totalStages,
              currentStep: `Calculating predictions for ${unpredictedUpcoming.length.toLocaleString()} matches...`,
            });
            this.recordStepAction(
              jobId,
              4,
              'predictions',
              `Calculating predictions for ${unpredictedUpcoming.length.toLocaleString()} upcoming matches`,
              'running',
              true
            );
            // Flush "Calculating predictions..." state before entering prediction engine
            await yieldToEventLoop();
            try {
              const predResult = await this.runStepWithTimeout(
                jobId,
                'Prediction calculation',
                // Fix 6 (coverage 745/1495) — the old budget (120 s floor,
                // 400 ms/fixture ≈ 7.5 min for 1,122 fixtures) could time
                // out and silently drop the tail of the batch (latest
                // dates, last leagues alphabetically) on 1 vCPU in
                // low-memory mode; runStepWithTimeout REJECTS on timeout,
                // so the whole step was lost. 300 s floor, 600 ms/fixture
                // (≈ 11 min for 1,122) stays inside the 90-min job
                // watchdog while covering the batch.
                // Odds-cap-347 fix: 600 ms/fixture still did not cover
                // the batch — every fixture without cached H2H costs one
                // sequential inline remote fetch (~1.7 s), so Stage 4
                // timed out at ~347 of 1,116 live. The budget is now
                // also the remaining watchdog minus a completion reserve
                // (see computeFullSyncStage4TimeoutMs), ~40 min for a
                // ~1,000-fixture set; the old terms stay as floors.
                computeFullSyncStage4TimeoutMs(unpredictedUpcoming.length, job.startTime),
                () =>
                  ServerEngine.recalculateUpcomingFromDbInChunks(
                    unpredictedUpcoming,
                    150,
                    (processed, total, predicted, skipped) => {
                      if (this.isTerminated(jobId)) return;
                      const pct = total > 0 ? Math.min(97, Math.round(87 + (processed / total) * 10)) : 92;
                      this.recordStepAction(
                        jobId,
                        4,
                        'predictions',
                        `Predicted ${processed}/${total} (${predicted} scored, ${skipped} skipped)`,
                        'running'
                      );
                      this.updateProgress(jobId, {
                        progress: pct,
                        stepIndex: 4,
                        totalSteps: totalStages,
                        currentStep: `Calculating predictions (${processed}/${total} matches)...`,
                        skippedCount: skipped,
                        predictionsCount: predicted,
                      });
                    },
                    {
                      // H2H fetch enabled in the prediction loop (was
                      // skipRemoteH2H: true, so fixtures outside the
                      // prefetch never got the 0.06 H2H pillar).
                      skipRemoteH2H: false,
                      alreadyClearedUpcoming: false,
                      collectFixtures: false,
                      shouldCancel: () => this.isTerminated(jobId),
                      precomputedMatches: stage4Matches,
                      precomputedVolatilityRecords: stage4VolRecords,
                      precomputedLeagueRules: stage4LeagueRules,
                      precomputedCalibrationProfile: stage4CalProfile,
                    }
                  )
              );
              calculatedPredictionsCount = predResult.predictedCount;
              unpredictedUpcoming.length = 0;
              // Fix 3 (coverage 745/1495) — surface the Stage 4 skip-reason
              // breakdown per run, so the sync log says *why* fixtures were
              // skipped (below 70%, missing history, errors, Melbet-gated
              // out) instead of just how many.
              loggerService.addLog({
                level: 'INFO',
                category: 'PREDICTION',
                source: 'SyncJob',
                message: `Stage 4 skip reasons: ${predResult.skippedCount} skipped of ${predResult.predictedCount + predResult.skippedCount} — ${predResult.skipReasons.missingMetadata} missing metadata, ${predResult.skipReasons.errors} errors, ${melbetGatedOutCount} not on Melbet`,
                details: {
                  jobId,
                  predictedCount: predResult.predictedCount,
                  skippedCount: predResult.skippedCount,
                  skipReasons: predResult.skipReasons,
                  melbetGatedOutCount,
                },
              });
              this.recordStepAction(
                jobId,
                4,
                'predictions',
                `Calculated ${predResult.predictedCount.toLocaleString()} predictions (${predResult.melbetOddsCount.toLocaleString()} with Melbet odds)`,
                'done',
                true
              );
              await yieldToEventLoop();
            } catch (predErr: any) {
              unpredictedUpcoming.length = 0;
              logSyncError('ERROR', 'PREDICTION', 'Stage 4 Prediction Calculation', predErr);
              this.recordStepAction(
                jobId,
                4,
                'predictions',
                'Completed predictions with partial cache retention',
                'warn',
                true
              );
            }
          }
          stage4Matches = undefined;
          stage4VolRecords = undefined;
          stage4LeagueRules = undefined;
          stage4CalProfile = undefined;
        } else {
          stage4Matches = undefined;
          stage4VolRecords = undefined;
          stage4LeagueRules = undefined;
          stage4CalProfile = undefined;
        }

        if (isSqliteEnabled() && !this.isTerminated(jobId)) {
          this.recordStepAction(jobId, 4, 'index', 'Checkpointing SQLite & warming feed index', 'running', true);
          this.updateProgress(jobId, {
            progress: 98,
            stepIndex: 4,
            totalSteps: totalStages,
            currentStep: 'Checkpointing SQLite & warming feed index...',
          });
          await yieldToEventLoop();
          try {
            trimTransientMemory(true);
            await yieldToEventLoop();
            checkpointSqliteWal('PASSIVE');
            await yieldToEventLoop();
            fixturesWorkerService.invalidate('all');
            await fixturesWorkerService.ensureIndexReady(true);
            await yieldToEventLoop();
            await fixturesWorkerService.getFeaturedHighConfidenceTips(true).catch((tipsErr: any) => {
              logSyncError('WARN', 'PREDICTION', 'Stage 4 Featured Tips Warmup', tipsErr);
              return null;
            });
          } catch (idxErr: any) {
            logSyncError('WARN', 'DATABASE', 'Stage 4 SQLite Checkpoint & Index Warmup', idxErr);
          }
          this.recordStepAction(jobId, 4, 'index', 'Database checkpointed & feed index ready', 'done', true);
          await yieldToEventLoop();
        }
        this.setStepStatus(jobId, 4, 'done');
      }
      trimTransientMemory();
      await yieldToEventLoop();

      const histPredCount = predictionsDb.countHistoricalPredictions();
      invalidatePublicPerformanceCache();

      if (isSqliteEnabled() && isScrapingEnabled() && !this.isTerminated(jobId)) {
        try {
          // Melbet gate: post-sync hydration only for Melbet-available
          // matches (freshest in-memory allow-list); ungated runs keep the
          // previous behaviour.
          hydrationWorkerService.enqueueMissingDataForUpcoming(
            melbetGateActive ? { onlyFixtureIds: availableFixtureIds } : undefined
          );
        } catch (hydErr: any) {
          logSyncError('WARN', 'ENGINE', 'Stage 4 Post-Sync Hydration Enqueue', hydErr);
        }
      } else {
        completenessService.invalidateCache();
      }
      await yieldToEventLoop();

      const updatedStats = await collectEngineStatsSummary();
      const totalStoredPredictions = updatedStats.predictionsCount;

      const melbetFunnelSuffix =
        flashscoreUpcomingCount > 0
          ? ` · Melbet ${melbetAvailableCount}/${flashscoreUpcomingCount} on Melbet${melbetFallbackUsed ? ' (fallback: Melbet check failed)' : ''}`
          : '';
      const finalMessage = isResetMode
        ? `Sync complete: ${historicalMatchesCount.toLocaleString()} historical, ${upcomingTotal.toLocaleString()} upcoming, ${oddsCaptured.toLocaleString()} odds, ${(calculatedPredictionsCount || totalStoredPredictions).toLocaleString()} predicted${melbetFunnelSuffix}`
        : `Sync complete: ${upcomingTotal.toLocaleString()} upcoming, ${oddsCaptured.toLocaleString()} odds, ${standingsSaved.toLocaleString()} standings, ${liveEnrichedCount.toLocaleString()} live${melbetFunnelSuffix}`;

      const now = Date.now();
      this.updateProgress(jobId, {
        status: 'COMPLETED',
        progress: 100,
        stepIndex: totalStages,
        totalSteps: totalStages,
        currentStep: 'Completed',
        matchesCount: historicalMatchesCount,
        upcomingCount: upcomingTotal,
        flashscoreUpcomingCount,
        melbetAvailableCount,
        melbetSkippedCount,
        melbetAvailabilityFallback: melbetFallbackUsed,
        oddsCount: oddsCaptured,
        standingsCount: standingsSaved,
        h2hCount: h2hHydrated,
        shotsCount: shotsEnriched,
        predictionsCount: totalStoredPredictions,
        historicalPredictionsCount: histPredCount,
        livePredictionsCount: liveEnrichedCount,
        stats: updatedStats,
        message: finalMessage,
        endTime: now,
        etaSeconds: 0,
      });

      loggerService.addLog({
        level: 'SUCCESS',
        category: 'DATABASE',
        source: 'SyncJobService',
        message: `4-stage Full Data Sync ${jobId} completed in ${((now - job.startTime) / 1000).toFixed(1)}s (${upcomingTotal} upcoming, ${oddsCaptured} odds, ${standingsSaved} standings, ${liveEnrichedCount} live${flashscoreUpcomingCount > 0 ? `; Melbet gate ${melbetAvailableCount}/${flashscoreUpcomingCount} on Melbet, ${melbetSkippedCount} not on Melbet${melbetFallbackUsed ? ' (fallback: Melbet check failed)' : ''}` : ''})`,
        details: {
          stats: updatedStats,
          flashscoreUpcomingCount,
          melbetAvailableCount,
          melbetSkippedCount,
          melbetAvailabilityFallback: melbetFallbackUsed,
        },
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
        message: `Sync job ${jobId} failed at Stage ${job.stepIndex}: ${errMsg}`,
        details: formatErrorDetails(err, {
          jobId,
          stepIndex: job.stepIndex,
          progress: job.progress,
          currentStep: job.currentStep,
          memoryRssMB: getRuntimeMemoryStats().rssMB,
        }),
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
      loggerService.setSyncVerboseMode(false);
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
        this.recordStepAction(
          jobId,
          1,
          'pred-reconcile',
          'Reconciling finished/live fixtures into Prediction History',
          'running',
          true
        );
        await predictionsDb.reconcileAndSyncResults({ force: false }).catch((recErr: any) => {
          console.warn('[SyncJobService] Pre-prediction reconciliation note:', recErr?.message || recErr);
        });
        this.recordStepAction(
          jobId,
          1,
          'pred-reconcile',
          'Reconciled finished results before evaluating upcoming fixtures',
          'done',
          true
        );
      } else {
        this.recordStepAction(
          jobId,
          1,
          'pred-reconcile',
          'Skipped reconciliation (clean reset selected)',
          'skipped',
          true
        );
      }

      if (!isSqliteEnabled() || this.isTerminated(jobId)) return;

      // Melbet availability gate (same rule as the Full Data Sync): this job
      // only hydrates and predicts matches a fresh snapshot says are on
      // Melbet. No fresh snapshot (or one recorded with the Melbet-outage
      // fallback) means ungated — previous behaviour. Fixtures the snapshot
      // never saw (listed after it was taken) pass through as available.
      let predictionGateActive = false;
      let predictionGateExcludedCount = 0;
      const applyPredictionMelbetGate = (slate: Fixture[]): Fixture[] => {
        const snapshot = db.getAppSettingJson<MelbetAvailabilitySnapshot>(
          MELBET_AVAILABILITY_SETTING_KEY
        );
        if (!isMelbetAvailabilitySnapshotFresh(snapshot) || !snapshot || snapshot.fallbackUsed) {
          return slate;
        }
        predictionGateActive = true;
        const gated = filterFixturesByMelbetAvailabilitySnapshot(slate, snapshot);
        const excluded = slate.length - gated.length;
        if (excluded > 0) {
          predictionGateExcludedCount += excluded;
          loggerService.addLog({
            level: 'INFO',
            category: 'PREDICTION',
            source: 'MelbetAvailabilityGate',
            message: `Prediction job ${jobId}: Melbet gate excluded ${excluded} upcoming fixtures not on Melbet (${gated.length} remain)`,
            details: { jobId, excluded, remaining: gated.length, checkedAt: snapshot.checkedAt },
          });
        }
        return gated;
      };

      this.recordStepAction(jobId, 1, 'slate-query', 'Querying unstarted upcoming fixtures from SQLite', 'running', true);
      let upcoming = getUnstartedUpcomingFixturesForPrediction();
      upcoming = applyPredictionMelbetGate(upcoming);
      this.touchHeartbeat(jobId);

      const initialCount = upcoming.length;
      this.recordStepAction(
        jobId,
        1,
        'slate-query',
        `Queued ${initialCount.toLocaleString()} unstarted upcoming fixtures${predictionGateExcludedCount > 0 ? ` (${predictionGateExcludedCount} not on Melbet excluded)` : ''}`,
        'done',
        true
      );
      this.setStepStatus(jobId, 1, 'done');

      if (initialCount === 0) {
        let backfilledCompleted = 0;
        if (options.resetData) {
          this.recordStepAction(jobId, 2, 'reset-slate', 'Clearing all existing prediction records', 'running', true);
          await predictionsDb.clearPredictions('all', 'reset_predictions');
          db.clearAllPredictionData();
          this.recordStepAction(jobId, 2, 'reset-slate', 'Cleared existing prediction data cleanly', 'done', true);
        } else {
          this.recordStepAction(jobId, 2, 'backfill-empty', 'Backfilling missing market summaries on stored predictions', 'running', true);
          backfilledCompleted = predictionsDb.backfillAllMarketPredictionsSync().updatedCount;
          this.recordStepAction(
            jobId,
            2,
            'backfill-empty',
            `Checked stored predictions (${backfilledCompleted} updated, no upcoming pending)`,
            'done',
            true
          );
        }
        this.setStepStatus(jobId, 2, 'done');
        if (isSqliteEnabled()) {
          try {
            checkpointSqliteWal('PASSIVE');
            fixturesWorkerService.invalidate();
            await fixturesWorkerService.ensureIndexReady(true);
          } catch {}
        }
        this.recordStepAction(jobId, 3, 'empty-done', 'No pending upcoming fixtures to recalculate', 'skipped', true);
        this.setStepStatus(jobId, 3, 'done');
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
            : predictionGateActive && predictionGateExcludedCount > 0
            ? 'No Melbet-available upcoming fixtures to update.'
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
        this.recordStepAction(jobId, 2, 'reset-slate', 'Clearing prior prediction slate, market values & caches', 'running', true);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await this.runStepWithTimeout(jobId, 'Resetting existing prediction data', 300_000, async () => {
          await predictionsDb.clearPredictions('all', 'reset_predictions');
          db.clearAllPredictionData();
        });
        this.recordStepAction(jobId, 2, 'reset-slate', 'Prior prediction slate cleared', 'done', true);
      }

      if (this.isTerminated(jobId)) return;

      // Step 2: Hydrate fresh Melbet odds (respecting kickoff-proximity TTLs) + H2H context BEFORE calculating predictions.
      // No fixture caps here any more (odds were capped at 120 fixtures /
      // 35s, H2H at 450 / 75s); the 10/20-min timeouts are safety watchdogs.
      if (isScrapingEnabled() && isSqliteEnabled() && !this.isTerminated(jobId)) {
        this.updateProgress(jobId, {
          progress: 18,
          stepIndex: 2,
          totalSteps: 3,
          upcomingCount: initialCount,
          currentStep: 'Refreshing imminent Melbet odds and missing H2H before running prediction engine...',
        });
        this.recordStepAction(jobId, 2, 'hydrate-odds', 'Refreshing imminent Melbet pre-match market odds', 'running', true);
        let predOddsCaptured = 0;
        await this.runStepWithTimeout(
          jobId,
          'Melbet odds hydration',
          10 * 60 * 1000,
          () =>
            melbetOddsService.prefetchOddsForUpcomingFixtures(
              upcoming,
              0,
              6,
              (_p, _t, fetched) => {
                predOddsCaptured = fetched;
              },
              {
                skipPredictionSync: true,
                shouldStop: () => this.isTerminated(jobId),
                signal: this.abortControllers.get(jobId)?.signal,
              }
            )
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
        this.recordStepAction(
          jobId,
          2,
          'hydrate-odds',
          `Imminent Melbet odds hydrated (${predOddsCaptured} refreshed)`,
          'done',
          true
        );
        if (this.isTerminated(jobId)) return;

        this.recordStepAction(jobId, 2, 'hydrate-h2h', 'Hydrating missing H2H & recent team form profiles', 'running', true);
        const h2hHydrated = await this.runStepWithTimeout(
          jobId,
          'H2H hydration',
          20 * 60 * 1000,
          async () => {
            return flashscoreScraperService.prefetchH2HForUpcomingFixtures(
              upcoming,
              0,
              8,
              () => this.isTerminated(jobId)
            );
          }
        ).catch(() => 0);
        this.recordStepAction(jobId, 2, 'hydrate-h2h', `H2H & form context hydrated (${h2hHydrated} updated)`, 'done', true);
        if (this.isTerminated(jobId)) return;
      } else if (isSqliteEnabled() && !this.isTerminated(jobId)) {
        this.recordStepAction(jobId, 2, 'hydrate-local', 'Hydrating local SQLite H2H feeds (remote scraping off)', 'running', true);
        // Pure local SQLite H2H hydration (zero network) when remote scraping is off
        const localH2h = await flashscoreScraperService
          .prefetchH2HForUpcomingFixtures(upcoming, 0, 1, () => this.isTerminated(jobId), {
            allowLocalFallback: true,
          })
          .catch(() => 0);
        this.recordStepAction(jobId, 2, 'hydrate-local', `Local H2H context hydrated (${localH2h} feeds linked)`, 'done', true);
      }

      if (this.isTerminated(jobId)) return;

      // Re-query unstarted upcoming fixtures after hydration so newly scraped metadata/odds are attached
      // and any fixtures that kicked off during Step 2 are excluded cleanly before purging upcoming predictions.
      upcoming = getUnstartedUpcomingFixturesForPrediction();
      upcoming = applyPredictionMelbetGate(upcoming);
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
        this.recordStepAction(
          jobId,
          2,
          'slate-prep',
          `Prepared clean prediction slate for ${totalCount.toLocaleString()} unstarted fixtures`,
          'running',
          true
        );
        await this.runStepWithTimeout(jobId, 'Refreshing upcoming prediction slate', 300_000, async () => {
          if (predictionGateActive) {
            // Gated slate: only clear predictions for fixtures actually
            // being recalculated, so predictions for matches outside the
            // Melbet gate are never wiped. Still skip started matches,
            // like the blanket clear does.
            const clearIds = upcoming
              .filter((f) => !isMatchStarted(f))
              .map((f) => f.id);
            predictionsDb.removePredictionsSync(clearIds);
          } else {
            await predictionsDb.clearPredictions('upcoming', 'update_predictions');
          }
        });
        this.recordStepAction(
          jobId,
          2,
          'slate-prep',
          `Cleared stale upcoming slate (${totalCount.toLocaleString()} unstarted matches ready)`,
          'done',
          true
        );
      }
      this.setStepStatus(jobId, 2, 'done');

      if (this.isTerminated(jobId)) return;

      // Step 3: Recalculate all-market + combo predictions in chunks using fresh DB + Melbet odds data
      try {
        flashscoreScraperService.clearCaches();
        melbetOddsService.trimIdleCaches(true);
        predictionsDb.trimMemoryCache();
        ServerEngine.invalidateHistoricalUniverseCache();
        if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
          global.gc();
        }
      } catch {}

      const existingCompletedCount = predictionsDb.count('completed');
      this.updateProgress(jobId, {
        progress: 22,
        stepIndex: 3,
        totalSteps: 3,
        upcomingCount: totalCount,
        currentStep: `Calculating Melbet-calibrated markets & combo predictions for ${totalCount} matches in chunks...`,
      });
      this.recordStepAction(
        jobId,
        3,
        'cal-setup',
        'Calibrating league volatilities, rules & Platt probability profile',
        'running',
        true
      );
      this.recordStepAction(
        jobId,
        3,
        'chunk-eval',
        `Evaluating ${totalCount.toLocaleString()} matches in chunked Poisson engine`,
        'running',
        true
      );
      await new Promise<void>((resolve) => setImmediate(resolve));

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
              this.recordStepAction(
                jobId,
                3,
                'chunk-eval',
                `Evaluating chunks: ${processed}/${total} matches (${predicted} predicted, ${skipped} skipped)`,
                'running'
              );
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
              // H2H fetch enabled in the prediction loop (was
              // skipRemoteH2H: true — see the Stage 4 call site above).
              skipRemoteH2H: false,
              alreadyClearedUpcoming: true,
              collectFixtures: false,
              shouldCancel: () => this.isTerminated(jobId),
            }
          )
      );
      upcoming.length = 0;
      this.recordStepAction(
        jobId,
        3,
        'cal-setup',
        'League volatilities, rules & Platt profile applied',
        'done',
        true
      );
      this.recordStepAction(
        jobId,
        3,
        'chunk-eval',
        `Engine complete: ${predictedCount} predicted (${melbetOddsCount} w/ Melbet odds, ${highData90Count} >=90% data), ${skippedCount} skipped`,
        'done',
        true
      );

      if (this.isTerminated(jobId)) return;

      if (isSqliteEnabled()) {
        this.recordStepAction(
          jobId,
          3,
          'index-warm',
          'Recomputing league rankings, rebuilding index & locking daily accumulators',
          'running',
          true
        );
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
          if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
            global.gc();
          }
          checkpointSqliteWal('PASSIVE');
          fixturesWorkerService.invalidate();
          await fixturesWorkerService.ensureIndexReady(true);
          await fixturesWorkerService.getFeaturedHighConfidenceTips(true).catch(() => null);
        } catch {}
        this.recordStepAction(
          jobId,
          3,
          'index-warm',
          'League rankings updated, feed index ready & featured accumulators warmed',
          'done',
          true
        );
      }
      invalidatePublicPerformanceCache();
      this.setStepStatus(jobId, 3, 'done');

      if (this.isTerminated(jobId)) return;

      if (isSqliteEnabled()) {
        try {
          if (isScrapingEnabled()) {
            hydrationWorkerService.enqueueMissingDataForUpcoming({ onlyMelbetAvailable: true });
          } else {
            completenessService.evaluateFleetCompleteness({ persist: true, quiet: true });
          }
        } catch {}
      }

      const finalStats = await collectEngineStatsSummary();
      const totalPredictionsCount = finalStats.predictionsCount;
      const finalMessage =
        `Successfully calculated all-market & combo predictions for ${predictedCount} upcoming matches ` +
        `(${melbetOddsCount} w/ Melbet odds, ${highData90Count} >=90% data, ${skippedCount} skipped)` +
        (predictionGateExcludedCount > 0
          ? ` (${predictionGateExcludedCount} not on Melbet excluded).`
          : '.');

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
        message: `Prediction update job ${jobId} completed: ${predictedCount} predicted (${melbetOddsCount} w/ Melbet odds, ${highData90Count} >=90% data), ${skippedCount} skipped${predictionGateExcludedCount > 0 ? `, ${predictionGateExcludedCount} not on Melbet excluded` : ''}`,
        details: { predictedCount, skippedCount, melbetOddsCount, highData90Count, totalUpcoming: totalCount, totalPredictionsCount, melbetGateExcludedCount: predictionGateExcludedCount },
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
