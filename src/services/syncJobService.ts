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
import { getCanonicalLeagues } from '../core/canonicalLeagues.js';
import { ESPN_COVERED_LEAGUE_CODES } from '../core/espnLeagueSlugs.js';
import {
  dbChunkStore,
  planFixtureChunks,
  planLeagueChunks,
  runChunkedLane,
  SYNC_CHUNK_PREDICTION_SIZE,
} from './syncChunks.js';
import { sharedHostRateLimiter } from './hostRateLimiter.js';
import {
  filterFixturesByMelbetAvailabilitySnapshot,
  isFixtureGatedOutBySnapshot,
  isMelbetAvailabilitySnapshotFresh,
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

/**
 * Full Sync universe merge (since the 2026-12-31 sync-gate removal):
 * the union of the Flashscore upcoming slate and the Melbet slate,
 * deduped by normalised team names + UTC kickoff date — the same
 * keying the old Melbet availability matcher used
 * (buildMelbetTeamDateKey). The Melbet row wins a collision because it
 * carries the Melbet identity/odds; a Flashscore row with no Melbet
 * counterpart survives as-is, so not-on-Melbet matches flow through
 * every stage. Fixtures with no usable team names are kept by id
 * (they are dropped later by the prediction input filter, not here).
 */
export function mergeFlashscoreAndMelbetUpcoming(
  flashscore: Fixture[],
  melbet: Fixture[]
): Fixture[] {
  const keyOf = (f: Fixture): string => {
    const home = cleanStr(f.homeTeam || '');
    const away = cleanStr(f.awayTeam || '');
    let date = String(f.matchDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) && f.timestamp) {
      const ms = f.timestamp > 1e11 ? f.timestamp : f.timestamp * 1000;
      date = new Date(ms).toISOString().slice(0, 10);
    }
    if (home && away && date) return `${home}:::${away}:::${date}`;
    return `id:${f.id}`;
  };
  const byKey = new Map<string, Fixture>();
  for (const f of flashscore || []) {
    if (!f?.id) continue;
    const key = keyOf(f);
    if (!byKey.has(key)) byKey.set(key, f);
  }
  for (const f of melbet || []) {
    if (!f?.id) continue;
    const key = keyOf(f);
    // Melbet row wins the collision.
    byKey.set(key, f);
  }
  return Array.from(byKey.values());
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
  // Internal resume bookkeeping (set by buildResumedJobState, not by
  // callers): when the job was resumed, how many times, and the
  // ORIGINAL start time — the negative game-match cache horizon for
  // the second odds pass (see melbetOddsService
  // honorNegativeGameCacheSinceMs) must cover lane 1's work from the
  // original run, not just the resumed run, because the in-memory
  // game-match cache survives an in-process watchdog auto-resume.
  _resumedAt?: number;
  _resumeCount?: number;
  _originalStartTime?: number;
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

// Odds gate removed (2026-12-31): the Full Sync odds lane used to
// budget time as N x a per-fixture allowance (400 ms, then 2,000 ms in
// commit 7d3c9b0), bounded by the remaining 90-min job watchdog minus a
// Stage 4 reserve. That remaining-watchdog term still truncated odds at
// ~346 whenever the lane started ~50 min into the job (5,400 - 3,000
// elapsed - 2,004 reserve = 396 s -> 2 x 396 / 2.3 ~= 344 fixtures),
// and the live 346 reading that prompted the removal came ~6 min after
// the 7d3c9b0 push — before a Railway deploy + Full Sync could possibly
// have run the new code, i.e. it was the old N x 400 ms cap. Either
// way the lane no longer has any budget of its own, and since the
// 2026-12-31 sync-gate removal it runs UNGATED: the prefetch fetches
// fresh odds for every upcoming fixture (no match-odds-cache skip), at
// the caller concurrency, with no consecutive-failure breaker and no
// origin-cooling stop. It stops only on job termination (the 90-min
// watchdog abort, user cancel, scraping/SQLite off) or when ALL Melbet
// origins are hard-blocked. Per-request timeouts (8.5 s on Railway)
// bound every individual fetch, and the prefetch's progress callbacks
// keep the job heartbeat alive. The 90-min watchdog, the memory
// governor and chunking stay the safety net. Stage 4 has no budget any
// more either (removed 2026-12-31): it runs until every upcoming
// fixture is predicted or the job terminates.

/**
 * Map a persisted interrupted job's step onto the 1..4 stage to resume
 * from. Legacy 8-step jobs map cleanly (rawStep 7-8 -> 4, 5-6 -> 3,
 * 3-4 -> 2, 1-2 -> 1); new 4-stage jobs map 1:1.
 *
 * Resume AT the interrupted stage. A job interrupted in Stage 3
 * (enrichment) must re-run Stage 3: that is where the odds lane and the
 * second odds pass live, and the old code advanced it straight to
 * Stage 4, so the resumed job never re-ran the odds lane and odds froze
 * at the pre-interruption count (~346-351) for that sync cycle. The
 * re-run is ungated since the 2026-12-31 sync-gate removal (fresh odds
 * for every fixture, no breaker, no rotation, no TTL fresh-skips), so a
 * resumed Stage 3 redo is the full enrichment, not just the missing
 * work.
 */
export function resolveResumeStep(rawStepIndex: number, totalSteps: number): number {
  const normalizedStep =
    totalSteps > 4
      ? rawStepIndex >= 7
        ? 4
        : Math.min(4, Math.max(1, Math.ceil(rawStepIndex / 2)))
      : Math.min(4, Math.max(1, rawStepIndex));
  return normalizedStep;
}

/**
 * Build the resumed state for an interrupted job (called by
 * resumeInterruptedJobsOnBoot after the expiry / superseded /
 * repeated-interruption guards have passed).
 *
 * The resumed run gets a FRESH startTime (the resume time). The 90-min
 * watchdog, the Stage 4 budget and the inactivity reap are all measured
 * from startTime, and keeping the ORIGINAL (pre-restart) start made a
 * resumed Stage 4's budget collapse to the N x 600 ms floor (~601 s for
 * N = 1,005 -> ~351 predictions at ~1.7 s/fixture) once the job was
 * >= ~75 min old, and got the resumed job reaped outright past 90 min.
 * The interruption was not the job's fault (a deploy restart), so the
 * resumed run gets a fresh 90-min clock; the original start is kept in
 * the resume log details for diagnosis. The priorResumes >= 1 guard
 * (a twice-interrupted job fails instead of looping) is unchanged.
 */
export function buildResumedJobState(
  saved: SyncJobState & { options?: Record<string, any> },
  now: number,
  priorResumes: number
): { job: SyncJobState; step: number; options: Record<string, any> } {
  const savedOptions =
    saved.options && typeof saved.options === 'object' ? saved.options : {};
  const nextOptions = {
    ...savedOptions,
    _resumedAt: now,
    _resumeCount: priorResumes + 1,
    _originalStartTime: savedOptions._originalStartTime ?? saved.startTime,
  };
  const job: SyncJobState = {
    ...saved,
    status: 'RUNNING',
    startTime: now,
    resumedAt: now,
    resumeCount: priorResumes + 1,
    lastUpdatedAt: now,
    currentStep:
      saved.jobType === 'PREDICTIONS'
        ? 'Server reconnected — resuming Calculate Predictions...'
        : 'Server reconnected — resuming Full Data Sync...',
  };
  const step = resolveResumeStep(saved.stepIndex || 1, saved.totalSteps || 4);
  return { job, step, options: nextOptions };
}
/**
 * Decide whether a watchdog-aborted job may resume itself in-process.
 *
 * A Full Sync aborted by the 90-min watchdog is NOT resumed by boot
 * recovery (that only runs on restart, and the job row is FAILED, not
 * RUNNING) — and there is no automatic Full Sync trigger anywhere
 * (providersRouter is the only startJob caller), so without this the
 * next manual sync would start a NEW job and re-run everything from
 * scratch, checkpoints included. A max-duration abort is therefore
 * auto-resumed exactly once, in-process, with a fresh clock (the same
 * buildResumedJobState the boot path uses): the resumed run skips done
 * chunks and continues at the next cursor.
 *
 * Strictly bounded: FULL jobs only (the prediction job has no chunk
 * checkpoints, so resuming it would redo everything), only when the
 * job actually timed out on max duration (an inactivity stall is a
 * genuinely stuck job — e.g. a long Retry-After pause — and must NOT
 * come back on its own), only once per job (resumeCount < 1, the same
 * "interrupted more than once fails" policy as the boot path), and
 * never while another job is active.
 */
export function shouldAutoResumeAfterWatchdog(
  job: SyncJobState | null | undefined,
  hasActiveJob: boolean
): boolean {
  return Boolean(
    job &&
      job.jobType === 'FULL' &&
      job.status === 'FAILED' &&
      job.timedOut === true &&
      (job.resumeCount || 0) < 1 &&
      !hasActiveJob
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
      db.pruneOldSyncChunks(24 * 60 * 60 * 1000);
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

        const { job: resumedJob, step: resumeStep, options: nextOptions } =
          buildResumedJobState(saved, now, priorResumes);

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
          details: {
            jobId: resumedJob.id,
            resumeStep,
            originalStartTime: saved.startTime,
            resumedStartTime: now,
          },
        });

        setTimeout(() => {
          if (resumedJob.jobType === 'PREDICTIONS') {
            this.executePredictionJob(resumedJob.id, { resetData: false }).catch((err) => {
              console.error(`[SyncJobService] Uncaught error resuming prediction job ${resumedJob.id}:`, err);
            });
          } else {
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

  private failStaleJob(job: SyncJobState, reason: string, isMaxDuration = false): void {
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

    // Max-duration abort of a Full Sync: resume it in-process (once)
    // instead of leaving it FAILED — see shouldAutoResumeAfterWatchdog.
    // Inactivity stalls never auto-resume. The 5 s delay lets the
    // aborted executeJob settle (its finally block) before the resume
    // re-enters it.
    if (isMaxDuration && shouldAutoResumeAfterWatchdog(job, Boolean(this.getActiveJobUnsafe()))) {
      this.scheduleWatchdogResume(job.id);
    }
  }

  private scheduleWatchdogResume(jobId: string): void {
    const timer = setTimeout(() => {
      this.resumeWatchdogAbortedJob(jobId).catch((err) => {
        console.error(`[SyncJobService] Uncaught error resuming watchdog-aborted job ${jobId}:`, err);
      });
    }, 5000);
    if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
  }

  /**
   * In-process resume of a Full Sync the 90-min watchdog aborted.
   * Same state construction as the boot path (fresh clock, resume at
   * the interrupted stage, _resumeCount persisted so a second
   * interruption still fails the job), but without the boot path's
   * expiry check — the original startTime is by definition > 90 min
   * old here, and the fresh clock is the point. Guards re-checked at
   * resume time: still FAILED + timed out, still no active job,
   * scraping still on, resumeCount still < 1.
   */
  private async resumeWatchdogAbortedJob(jobId: string): Promise<boolean> {
    const saved = this.jobs.get(jobId) ?? (isSqliteEnabled() ? db.getSyncJobById(jobId) : null);
    if (!saved || !shouldAutoResumeAfterWatchdog(saved, Boolean(this.getActiveJobUnsafe()))) return false;
    if (!isScrapingEnabled()) return false;

    const now = Date.now();
    const savedState = saved as SyncJobState & { options?: Record<string, any> };
    const { job: resumedJob, step: resumeStep, options: nextOptions } = buildResumedJobState(
      savedState,
      now,
      savedState.resumeCount || 0
    );
    this.jobs.set(resumedJob.id, resumedJob);
    this.abortControllers.set(resumedJob.id, new AbortController());
    this.startWatchdog();
    this.persistJobState(resumedJob, true, nextOptions);

    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'SyncJobService',
      message: `Auto-resuming Full Data Sync job ${resumedJob.id} after 90-min watchdog abort (chunk checkpoints: done chunks skipped)`,
      details: { jobId: resumedJob.id, resumeStep, originalStartTime: saved.startTime, resumedStartTime: now },
    });

    setTimeout(() => {
      this.executeJob(resumedJob.id, {
        resetDatabase: false,
        resetRawFeeds: false,
        autoCalculatePredictions: true,
        startFromStep: resumeStep,
      }).catch((err) => {
        console.error(`[SyncJobService] Uncaught error resuming watchdog-aborted job ${resumedJob.id}:`, err);
      });
    }, 50);
    return true;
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
            `Job exceeded maximum runtime limit (${Math.round(maxDuration / 1000)}s)`,
            true
          );
        } else if (now - lastTouch > JOB_INACTIVITY_TIMEOUT_MS) {
          this.failStaleJob(
            job,
            `Job stalled with no progress update for ${Math.round((now - lastTouch) / 1000)}s`,
            false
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
    db.clearSyncChunks();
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
      _resumedAt: undefined,
      _resumeCount: undefined,
      _originalStartTime: undefined,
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

    // SYNC STALL 120s (2026-12-31): paced activity keeps the job
    // heartbeat alive. Every paced fetch and every <=10 s slice of a
    // long pacer wait ticks lastUpdatedAt, so a long paced lane (e.g.
    // Stage 2's archive crawl inside syncHistoricalData) can never
    // look stalled to the 120 s inactivity watchdog. Installed here so
    // every entry point (fresh start, boot resume, watchdog resume)
    // gets it; cleared in the finally below.
    sharedHostRateLimiter.setActivityListener(() => this.touchHeartbeat(jobId));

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

    // NOTE: there is no scoped soft-deadline controller any more
    // (removed 2026-12-31 with the sync gates): no Full Sync scraping
    // step has a deadline of its own. Steps stop only on job
    // termination; the 90-min watchdog is the bound.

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
      // Then the universe merge: Flashscore is the upcoming universe
      // and the Melbet slate is merged into it — NO Melbet availability
      // gate any more (removed 2026-12-31). Every upcoming fixture,
      // on Melbet or not, flows into backfill and Stages 3/4.
      // =========================================================================
      let upcoming: Fixture[] = [];
      let historicalMatchesCount = 0;

      if (shouldSkipStep(2)) {
        // No row limit: db.getUpcomingFixtures defaults to 100000 rows, which
        // is the safety bound; the old limit: 4000 silently dropped fixtures.
        upcoming = db.getUpcomingFixtures({ skipSort: true });
        historicalMatchesCount = db.getStatsSummary().totalMatches;
        // Resumed job: Stage 2 ran in the previous attempt — the full
        // stored upcoming set is reused as-is. No Melbet availability
        // snapshot is consulted any more (gate removed 2026-12-31).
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

        // Discovery lanes have NO timeout any more (removed 2026-12-31):
        // the old 910 s step timeouts could truncate schedule/history
        // discovery mid-run. Both lanes run until done or job
        // termination; the 90-min job watchdog is the bound.
        // The Flashscore upcoming slate is the universe; the Melbet
        // slate is merged into it below (no gate).
        let flashscoreUpcoming: Fixture[] = [];
        const laneMelbet = (async (): Promise<Fixture[]> => {
          try {
            const fixtures = await melbetOddsService.scrapeUpcomingFixtures({
              forceRefresh: true,
              manualFullSync: true,
              shouldStop: () => this.isTerminated(jobId),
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
          } catch (err: any) {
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
          }
        })();

        const laneFlashscore = (async (): Promise<number> => {
          try {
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
          } catch (err: any) {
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
          }
        })();

        const [melbetSettled] = await Promise.allSettled([laneMelbet, laneFlashscore]);
        const melbetSlate: Fixture[] =
          melbetSettled.status === 'fulfilled' && Array.isArray(melbetSettled.value)
            ? melbetSettled.value
            : [];
        // --- Universe merge (end of Stage 2) ---
        // The Full Sync universe is the UNION of the Flashscore upcoming
        // slate and the Melbet slate, deduped by team names + UTC
        // kickoff date (the Melbet row wins a collision — it carries the
        // Melbet identity/odds). No Melbet availability gate any more
        // (removed 2026-12-31): matches not on Melbet flow through
        // every stage like the rest. If both lanes produced nothing,
        // fall back to the stored upcoming table so an outage does not
        // empty the sync.
        if (flashscoreUpcoming.length > 0 || melbetSlate.length > 0) {
          upcoming = mergeFlashscoreAndMelbetUpcoming(flashscoreUpcoming, melbetSlate);
        } else if (upcoming.length === 0) {
          upcoming = db.getUpcomingFixtures({ skipSort: true });
        }
        // The Flashscore lane only writes its fixtures to the
        // flashscore_scraped_matches index — persist the full Flashscore
        // set into upcoming_fixtures here so not-on-Melbet matches stay
        // listed (the old gate block did this for the not-available
        // subset only).
        if (flashscoreUpcoming.length > 0) {
          try {
            await db.saveUpcomingFixtures(flashscoreUpcoming);
          } catch (saveErr: any) {
            logSyncError('WARN', 'DATABASE', 'Stage 2 Save Flashscore Fixtures', saveErr, {
              count: flashscoreUpcoming.length,
            });
          }
        }
        loggerService.addLog({
          level: 'SUCCESS',
          category: 'SCRAPER',
          source: 'FullSyncUniverse',
          message: `Full Sync universe: ${upcoming.length.toLocaleString()} upcoming fixtures (${flashscoreUpcoming.length.toLocaleString()} Flashscore, ${melbetSlate.length.toLocaleString()} Melbet) — no availability gate`,
          details: {
            jobId,
            flashscoreUpcomingCount: flashscoreUpcoming.length,
            melbetSlateCount: melbetSlate.length,
            upcomingCount: upcoming.length,
          },
        });
        this.recordStepAction(
          jobId,
          2,
          'universe-merge',
          `Universe: ${upcoming.length.toLocaleString()} upcoming fixtures (${flashscoreUpcoming.length.toLocaleString()} Flashscore, ${melbetSlate.length.toLocaleString()} Melbet)`,
          'done',
          true
        );
        this.updateProgress(jobId, {
          progress: 37,
          stepIndex: 2,
          totalSteps: totalStages,
          upcomingCount: upcoming.length,
          matchesCount: historicalMatchesCount,
        });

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
            // skipMelbetPurge: the registry seed must not delete the
            // not-on-Melbet fixtures Stage 2 just saved (gate removed
            // 2026-12-31).
            flashscoreScraperService.seedAndSyncLeagueRegistry(upcoming, { skipMelbetPurge: true });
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
              // No per-run league cap (was top 22/30) and no deadline
              // any more (removed 2026-12-31): every low-alignment
              // league is attempted, until the job terminates.
              for (let i = 0; i < lowAlignment.length; i += 4) {
                if (this.isTerminated(jobId)) break;
                await Promise.allSettled(
                  lowAlignment.slice(i, i + 4).map(async (item) => {
                    if (this.isTerminated(jobId)) return;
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

          // No maxLeagues cap, no backfill deadline and no step timeout
          // any more (removed 2026-12-31): the service attempts every
          // under-covered league in deficit order until the job
          // terminates. The 90-min job watchdog is the bound.
          //
          // Checkpointed (2026-12-31): the backfill runs in league-group
          // chunks (syncChunks.ts), so a watchdog abort resumes at the
          // next league group instead of re-running the whole backfill.
          // Each chunk call re-derives its active leagues from its own
          // fixture subset; leagues already at the 50-match threshold
          // are skipped inside the service, as before.
          const backfillTask = (async () => {
            const byLeague = new Map<string, Fixture[]>();
            for (const f of upcoming) {
              const code = String(f.league || '').toLowerCase().trim();
              if (!code || code === 'all') continue;
              const arr = byLeague.get(code) ?? [];
              arr.push(f);
              byLeague.set(code, arr);
            }
            let histMap: Map<string, number>;
            try {
              histMap = db.getLeagueRegistryMatchCountMap();
            } catch {
              histMap = new Map();
            }
            const leagueCodes = [...byLeague.keys()].sort((a, b) => {
              const deficitA = 50 - (histMap.get(a) || 0);
              const deficitB = 50 - (histMap.get(b) || 0);
              return deficitB - deficitA || (byLeague.get(b)?.length || 0) - (byLeague.get(a)?.length || 0);
            });
            const planned = planLeagueChunks('backfill', leagueCodes);
            let leaguesAttempted = 0;
            let matchesInserted = 0;
            const res = await runChunkedLane(
              jobId,
              'backfill',
              planned,
              async (chunk) => {
                const chunkFixtures = (chunk.items as string[]).flatMap((code) => byLeague.get(code) ?? []);
                return flashscoreScraperService.syncHistoricalArchivesForUpcomingLeagues(chunkFixtures, {
                  minHistoricalThreshold: 50,
                  maxSeasons: 2,
                  shouldStop: () => this.isTerminated(jobId),
                });
              },
              {
                store: dbChunkStore,
                shouldStop: () => this.isTerminated(jobId),
                onHeartbeat: () => this.touchHeartbeat(jobId),
                onChunkDead: (key, err) =>
                  logSyncError('WARN', 'SCRAPER', `Stage 2 Backfill Chunk ${key} dead-lettered`, new Error(err)),
              }
            );
            for (const r of res.results) {
              leaguesAttempted += r.result.leaguesAttempted;
              matchesInserted += r.result.matchesInserted;
            }
            if (res.dead > 0) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'SyncJobService',
                message: `Stage 2 backfill: ${res.dead} league chunk(s) dead-lettered (retried on the next sync)`,
                details: { jobId, deadChunks: res.deadChunks.map((d) => d.chunkKey) },
              });
            }
            return { leaguesAttempted, matchesInserted };
          })().catch((bfErr: any) => {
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

        // Lane A: Melbet Odds — NO lane budget and NO cache/breaker
        // gates any more (odds gate removed 2026-12-31; cache skip,
        // breaker and cooling stop removed 2026-12-31 — the prefetch
        // runs UNGATED). A per-fixture GetGameZip costs ~2.3 s once the
        // top-listing preload is exhausted, and that preload only covers
        // today's games (verified live: the Get1x2_VZip top listing
        // returned ~50 games, all kicking off within hours; GetChampZip
        // carries no odds at all). The prefetch below runs until every
        // upcoming fixture has been attempted, fresh, and stops only on
        // job termination or when ALL Melbet origins are hard-blocked —
        // the 90-min job watchdog and the memory governor are the
        // safety net, not a lane timeout.
        this.recordStepAction(
          jobId,
          3,
          'melbet-odds',
          `Melbet odds: scanning ${upcoming.length.toLocaleString()} upcoming matches`,
          'running',
          true
        );

        // Checkpointed (2026-12-31): the odds lane runs in 25-fixture
        // chunks (syncChunks.ts) instead of one call over the whole
        // universe. A resumed job skips chunks whose odds are already
        // fetched and continues at the next cursor — previously a
        // resumed Stage 3 re-fetched every fixture's odds (~20 min
        // wasted). Chunks run in LIVE -> today -> upcoming order; the
        // prefetch still sorts candidates inside each chunk exactly as
        // before (missing-first, popularity, kickoff).
        const laneMelbetOdds = (async () => {
          try {
            const planned = planFixtureChunks('odds', upcoming);
            let processedTotal = 0;
            let fetchedTotal = 0;
            const res = await runChunkedLane(
              jobId,
              'odds',
              planned,
              async (chunk) => {
                const chunkBase = processedTotal;
                const fetchedBase = fetchedTotal;
                const count = await melbetOddsService.prefetchOddsForUpcomingFixtures(
                  chunk.items,
                  0,
                  runtimeConstraints.scraperMaxConcurrency,
                  (processed, total, fetchedCount) => {
                    if (this.isTerminated(jobId)) return;
                    oddsCaptured = fetchedBase + fetchedCount;
                    melbetLaneFrac =
                      upcoming.length > 0 ? Math.min(1, (chunkBase + processed) / upcoming.length) : 1;
                    laneSummaries.melbet = `${oddsCaptured}/${chunkBase + processed}`;
                    this.recordStepAction(
                      jobId,
                      3,
                      'melbet-odds',
                      `Melbet odds: ${chunkBase + processed}/${upcoming.length} checked (${oddsCaptured} captured)`,
                      'running'
                    );
                    emitStage3Progress();
                  },
                  {
                    ungated: true,
                    skipPredictionSync: true,
                    shouldStop: () => this.isTerminated(jobId),
                  }
                );
                processedTotal = chunkBase + chunk.items.length;
                fetchedTotal = fetchedBase + count;
                return count;
              },
              {
                store: dbChunkStore,
                shouldStop: () => this.isTerminated(jobId),
                onHeartbeat: () => this.touchHeartbeat(jobId),
                onChunkDead: (key, err) =>
                  logSyncError('WARN', 'SCRAPER', `Stage 3 Odds Chunk ${key} dead-lettered`, new Error(err)),
              }
            );
            oddsCaptured = Math.max(oddsCaptured, fetchedTotal);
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
            if (res.dead > 0) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'SyncJobService',
                message: `Stage 3 odds lane: ${res.dead} chunk(s) dead-lettered (retried on the next sync)`,
                details: { jobId, deadChunks: res.deadChunks.map((d) => d.chunkKey) },
              });
            }
          } catch (oddsErr: any) {
            if (this.isTerminated(jobId)) return;
            melbetLaneFrac = 1;
            laneSummaries.melbet = `${oddsCaptured} partial`;
            logSyncError('ERROR', 'SCRAPER', 'Stage 3 Melbet Odds Lane', oddsErr, { oddsCaptured });
            this.recordStepAction(
              jobId,
              3,
              'melbet-odds',
              `Melbet odds partial pass (${oddsCaptured.toLocaleString()} captured before abort)`,
              'warn',
              true
            );
            emitStage3Progress();
          }
        })();

        // Lane B: Flashscore serialized sub-pipeline (prevents origin 429s)
        const laneFlashscoreEnrich = (async () => {
          // B1. League Standings (0 -> 0.35), ungated since the
          // 2026-12-31 sync-gate removal: no step timeout, no fresh-skip
          // (skipFreshMs 0 — every table is re-fetched), no rotation
          // cursor, no circuit breaker, no league restriction. Every
          // catalog league is attempted until the job terminates.
          if (!this.isTerminated(jobId)) {
            this.recordStepAction(jobId, 3, 'standings', 'Syncing league standings tables', 'running', true);
            // Checkpointed (2026-12-31): standings run in league-code
            // chunks via onlyLeagueCodes, so a watchdog abort resumes at
            // the next league group. The code list is the union of the
            // sources syncAllCatalogStandings seeds from (active
            // upcoming leagues, canonical list, registry, cached Melbet
            // leagues) so no league the unchunked call would have
            // attempted is dropped by chunking.
            const standingsCodes = new Set<string>();
            for (const f of upcoming) {
              const c = String(f.league || '').toLowerCase().trim();
              if (c && c !== 'all') standingsCodes.add(c);
            }
            for (const l of getCanonicalLeagues()) standingsCodes.add(String(l.code || '').toLowerCase());
            try {
              for (const r of db.getLeagueRegistryAll()) {
                standingsCodes.add(String(r.leagueCode || '').toLowerCase());
              }
            } catch {}
            try {
              for (const ml of melbetOddsService.getCachedMelbetLeagues()) {
                standingsCodes.add(String(ml.code || '').toLowerCase());
              }
            } catch {}
            const standingsPlanned = planLeagueChunks('standings', [...standingsCodes]);
            let standTotalAttempted = 0;
            let standSavedCount = 0;
            let standSkippedFresh = 0;
            let standAborted = false;
            let standCircuitBroken = false;
            const standRes = await runChunkedLane(
              jobId,
              'standings',
              standingsPlanned,
              async (chunk) => {
                const chunkBase = standTotalAttempted;
                const savedBase = standSavedCount;
                return flashscoreScraperService.syncAllCatalogStandings(
                  (processed, total, saved) => {
                    if (this.isTerminated(jobId)) return;
                    standingsSaved = savedBase + saved;
                    fsLaneFrac =
                      standingsPlanned.length > 0
                        ? Math.min(0.35, ((chunkBase + processed) / Math.max(1, standingsPlanned.length * 15)) * 0.35)
                        : 0.35;
                    laneSummaries.fs = `standings ${standingsSaved}/${chunkBase + processed}`;
                    this.recordStepAction(
                      jobId,
                      3,
                      'standings',
                      `Standings: ${chunkBase + processed} checked (${standingsSaved} saved)`,
                      'running'
                    );
                    emitStage3Progress();
                  },
                  {
                    shouldStop: () => this.isTerminated(jobId),
                    skipFreshMs: 0,
                    noRotation: true,
                    disableCircuitBreaker: true,
                    onlyLeagueCodes: new Set(chunk.items as string[]),
                  }
                );
              },
              {
                store: dbChunkStore,
                shouldStop: () => this.isTerminated(jobId),
                onHeartbeat: () => this.touchHeartbeat(jobId),
                onChunkDead: (key, err) =>
                  logSyncError('WARN', 'SCRAPER', `Stage 3 Standings Chunk ${key} dead-lettered`, new Error(err)),
              }
            )
              .then((res) => {
                for (const r of res.results) {
                  standTotalAttempted += r.result.totalAttempted;
                  standSavedCount += r.result.savedCount;
                  standSkippedFresh += r.result.skippedFresh || 0;
                  standAborted = standAborted || Boolean(r.result.aborted);
                  standCircuitBroken = standCircuitBroken || Boolean(r.result.circuitBroken);
                }
                if (res.dead > 0) {
                  standAborted = true;
                  loggerService.addLog({
                    level: 'WARN',
                    category: 'SCRAPER',
                    source: 'SyncJobService',
                    message: `Stage 3 standings: ${res.dead} league chunk(s) dead-lettered (retried on the next sync)`,
                    details: { jobId, deadChunks: res.deadChunks.map((d) => d.chunkKey) },
                  });
                }
                return {
                  totalAttempted: standTotalAttempted,
                  savedCount: standSavedCount,
                  skippedFresh: standSkippedFresh,
                  aborted: standAborted,
                  circuitBroken: standCircuitBroken,
                };
              })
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
              });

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
          // historical_matches when H2H is derived from it. Ungated
          // since the 2026-12-31 sync-gate removal: every slug-mapped
          // league is attempted, TTL fresh-skips and unavailable marks
          // ignored, no deadline, no breaker; never fails the sync
          // (errors are logged, step reports warn/done).
          if (!this.isTerminated(jobId)) {
            this.recordStepAction(jobId, 3, 'espn', 'ESPN standings & history backfill', 'running', true);
            // Checkpointed (2026-12-31): ESPN runs in league-code chunks
            // via onlyLeagueCodes, so a watchdog abort resumes at the
            // next league group. syncEspnLeagues re-ranks from its
            // persisted state per call; with ungated (no max-leagues
            // cap) every league in the chunk's set is attempted.
            const espnPlanned = planLeagueChunks('espn', ESPN_COVERED_LEAGUE_CODES);
            const espnAgg = {
              leaguesAttempted: 0,
              standingsSaved: 0,
              standingsSkippedFresh: 0,
              historyInserted: 0,
              historySkippedFresh: 0,
              skippedUnavailable: 0,
              errors: [] as string[],
            };
            const espnRes = await runChunkedLane(
              jobId,
              'espn',
              espnPlanned,
              async (chunk) =>
                syncEspnLeagues({
                  upcoming,
                  ungated: true,
                  shouldStop: () => this.isTerminated(jobId),
                  onlyLeagueCodes: new Set(chunk.items as string[]),
                }),
              {
                store: dbChunkStore,
                shouldStop: () => this.isTerminated(jobId),
                onHeartbeat: () => this.touchHeartbeat(jobId),
                onChunkDead: (key, err) =>
                  logSyncError('WARN', 'SCRAPER', `Stage 3 ESPN Chunk ${key} dead-lettered`, new Error(err)),
              }
            )
              .then((res) => {
                for (const r of res.results) {
                  espnAgg.leaguesAttempted += r.result.leaguesAttempted;
                  espnAgg.standingsSaved += r.result.standingsSaved;
                  espnAgg.standingsSkippedFresh += r.result.standingsSkippedFresh;
                  espnAgg.historyInserted += r.result.historyInserted;
                  espnAgg.historySkippedFresh += r.result.historySkippedFresh;
                  espnAgg.skippedUnavailable += r.result.skippedUnavailable;
                  espnAgg.errors.push(...(r.result.errors || []));
                }
                if (res.dead > 0) {
                  espnAgg.errors.push(`${res.dead} ESPN league chunk(s) dead-lettered (retried on the next sync)`);
                  loggerService.addLog({
                    level: 'WARN',
                    category: 'SCRAPER',
                    source: 'SyncJobService',
                    message: `Stage 3 ESPN: ${res.dead} league chunk(s) dead-lettered (retried on the next sync)`,
                    details: { jobId, deadChunks: res.deadChunks.map((d) => d.chunkKey) },
                  });
                }
                return espnAgg;
              })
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
              });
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
          // priority fixtures) and no step timeout any more (removed
          // 2026-12-31), so H2H is prefetched for all upcoming fixtures
          // until the job terminates. The populated-H2H measurement
          // cache skip stays: H2H for a fixture pair is static once
          // measured, and re-fetching it every sync adds nothing.
          if (!this.isTerminated(jobId)) {
            laneSummaries.fs = 'H2H & form';
            this.recordStepAction(jobId, 3, 'h2h', `Hydrating H2H & form (all ${upcoming.length.toLocaleString()} upcoming matches)`, 'running', true);
            // Checkpointed (2026-12-31): H2H runs in 25-fixture chunks,
            // so a watchdog abort resumes at the next chunk. The
            // populated-H2H measurement cache skip still applies inside
            // each chunk call (H2H for a fixture pair is static once
            // measured), so a re-run chunk is cheap.
            const h2hPlanned = planFixtureChunks('h2h', upcoming);
            let h2hTotal = 0;
            const h2hRes = await runChunkedLane(
              jobId,
              'h2h',
              h2hPlanned,
              async (chunk) =>
                flashscoreScraperService.prefetchH2HForUpcomingFixtures(
                  chunk.items,
                  0,
                  runtimeConstraints.isLowMemoryMode ? 4 : 6,
                  () => this.isTerminated(jobId)
                ),
              {
                store: dbChunkStore,
                shouldStop: () => this.isTerminated(jobId),
                onHeartbeat: () => this.touchHeartbeat(jobId),
                onChunkDead: (key, err) =>
                  logSyncError('WARN', 'SCRAPER', `Stage 3 H2H Chunk ${key} dead-lettered`, new Error(err)),
              }
            ).catch((err: any) => {
              if (this.isTerminated(jobId)) return { done: 0, dead: 0, failed: 0, results: [], deadChunks: [], summary: {} };
              logSyncError('ERROR', 'SCRAPER', 'Stage 3 H2H Prefetch', err, { h2hHydrated });
              return { done: 0, dead: 0, failed: 0, results: [], deadChunks: [], summary: {} };
            });
            for (const r of h2hRes.results) h2hTotal += r.result;
            h2hHydrated = h2hTotal;
            if (h2hRes.dead > 0) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'SyncJobService',
                message: `Stage 3 H2H: ${h2hRes.dead} chunk(s) dead-lettered (retried on the next sync)`,
                details: { jobId, deadChunks: h2hRes.deadChunks.map((d) => d.chunkKey) },
              });
            }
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

          // B3. Shot Telemetry (0.65 -> 0.95), ungated since the
          // 2026-12-31 sync-gate removal: no step timeout, no deadline,
          // no circuit breaker, no 1,000-target cap. No team cap (was
          // 40/70) and no fixture-window cap. Per-item 4.5 s hard caps
          // stay (a hung feed must still fail fast).
          if (!this.isTerminated(jobId)) {
            laneSummaries.fs = 'shots';
            let shotMeta = {
              enriched: 0,
              processed: 0,
              total: 0,
              aborted: false,
              circuitBroken: false,
            };
            this.recordStepAction(jobId, 3, 'shots', 'Enriching recent shot & corner telemetry', 'running', true);
            // Checkpointed (2026-12-31): shots run in 25-fixture chunks,
            // so a watchdog abort resumes at the next chunk. Progress
            // aggregates across chunks (chunkBase + within-chunk).
            const shotsPlanned = planFixtureChunks('shots', upcoming);
            let shotsProcessedTotal = 0;
            let shotsEnrichedTotal = 0;
            let shotsTotal = 0;
            const shotsRes = await runChunkedLane(
              jobId,
              'shots',
              shotsPlanned,
              async (chunk) => {
                const chunkBase = shotsProcessedTotal;
                const enrichedBase = shotsEnrichedTotal;
                let chunkMeta = { enriched: 0, processed: 0, total: 0, aborted: false, circuitBroken: false };
                const n = await flashscoreScraperService.enrichHistoricalShotStatsForUpcomingTeams(
                  chunk.items,
                  0,
                  runtimeConstraints.scraperMaxConcurrency,
                  {
                    fixtureWindowLimit: 0,
                    shouldStop: () => this.isTerminated(jobId),
                    disableCircuitBreaker: true,
                    noTargetLimit: true,
                    onProgress: (processed, total, enriched) => {
                      if (this.isTerminated(jobId)) return;
                      shotsEnriched = enrichedBase + enriched;
                      shotsTotal = Math.max(shotsTotal, chunkBase + total);
                      fsLaneFrac =
                        shotsTotal > 0 ? Math.min(0.95, 0.8 + ((chunkBase + processed) / shotsTotal) * 0.15) : 0.95;
                      laneSummaries.fs = `shots ${shotsEnriched}/${chunkBase + processed}`;
                      this.recordStepAction(
                        jobId,
                        3,
                        'shots',
                        `Shot telemetry: ${chunkBase + processed}/${shotsTotal} feeds (${shotsEnriched} enriched)`,
                        'running'
                      );
                      emitStage3Progress();
                    },
                    onComplete: (meta) => {
                      chunkMeta = meta;
                    },
                  }
                );
                shotsProcessedTotal = chunkBase + chunk.items.length;
                shotsEnrichedTotal = enrichedBase + n;
                return { count: n, meta: chunkMeta };
              },
              {
                store: dbChunkStore,
                shouldStop: () => this.isTerminated(jobId),
                onHeartbeat: () => this.touchHeartbeat(jobId),
                onChunkDead: (key, err) =>
                  logSyncError('WARN', 'SCRAPER', `Stage 3 Shots Chunk ${key} dead-lettered`, new Error(err)),
              }
            ).catch((shotErr: any) => {
              shotMeta.aborted = true;
              logSyncError('ERROR', 'SCRAPER', 'Stage 3 Shot Telemetry', shotErr, { shotsEnriched, shotMeta });
              return { done: 0, dead: 0, failed: 0, results: [], deadChunks: [], summary: {} };
            });
            for (const r of shotsRes.results) {
              shotMeta.enriched += r.result.meta.enriched;
              shotMeta.processed += r.result.meta.processed;
              shotMeta.total += r.result.meta.total;
              shotMeta.aborted = shotMeta.aborted || r.result.meta.aborted;
              shotMeta.circuitBroken = shotMeta.circuitBroken || r.result.meta.circuitBroken;
            }
            shotsEnriched = shotsEnrichedTotal;
            if (shotsRes.dead > 0) {
              shotMeta.aborted = true;
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'SyncJobService',
                message: `Stage 3 shots: ${shotsRes.dead} chunk(s) dead-lettered (retried on the next sync)`,
                details: { jobId, deadChunks: shotsRes.deadChunks.map((d) => d.chunkKey) },
              });
            }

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

          // B5. Live Scores Snapshot (0.95 -> 1.0) — no step timeout
          // any more (removed 2026-12-31); the single feed fetch runs
          // until done or job termination.
          if (!this.isTerminated(jobId)) {
            laneSummaries.fs = 'live scores';
            try {
              liveScores = await flashscoreScraperService.getLiveScores();
            } catch (liveErr: any) {
              logSyncError('ERROR', 'SCRAPER', 'Stage 3 Live Scores Scrape', liveErr);
              liveScores = [];
            }
            fsLaneFrac = 1;
            laneSummaries.fs = `${liveScores.length} live`;
            emitStage3Progress();
          }
        })();

        await Promise.allSettled([laneMelbetOdds, laneFlashscoreEnrich]);
        if (this.isTerminated(jobId)) return;

        // Second odds pass, before Stage 4: the still-odds-less subset
        // is retried whatever the first lane missed (transient failure),
        // ungated (fresh fetch, no breaker) like the first lane. No
        // budget on the second pass either: it runs until done, bounded
        // only by the 90-min job watchdog and the memory governor.
        //
        // The pass reports progress live (2026-12-31 fix): before this
        // fix it passed NO onProgress callback, so the job sat frozen
        // at 82% with every Stage 3 action already 'done' for the whole
        // pass (~10-15 min live) and looked stuck after Stage 3. It now
        // updates the same step action / odds count lane 1 uses, and it
        // fails fast on fixtures lane 1 already proved absent from
        // Melbet in THIS job (negativeCacheHorizonMs, see
        // melbetOddsService honorNegativeGameCacheSinceMs) instead of
        // re-paying the full resolve cost (top listing + up to 3
        // searches) for each of them.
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
              // Checkpointed (2026-12-31): the second pass runs in
              // 25-fixture chunks like the first lane, under its own
              // lane name, so a resumed job does not re-fetch odds it
              // already captured in this pass.
              const lane1OddsCaptured = oddsCaptured;
              // Job-scoped negative-cache horizon: after a watchdog
              // auto-resume the clock is fresh but the in-memory
              // game-match cache still holds lane 1's negatives from
              // the ORIGINAL run, so the horizon is the original start.
              const negativeCacheHorizonMs =
                options._originalStartTime ?? job?.startTime ?? Date.now();
              let secondProcessedTotal = 0;
              let secondFetchedTotal = 0;
              this.recordStepAction(
                jobId,
                3,
                'melbet-odds',
                `Melbet odds second pass: retrying ${stillMissingOdds.length.toLocaleString()} still-odds-less fixtures`,
                'running',
                true
              );
              const secondPlanned = planFixtureChunks('odds-second', stillMissingOdds);
              let secondTotal = 0;
              const secondRes = await runChunkedLane(
                jobId,
                'odds-second',
                secondPlanned,
                async (chunk) => {
                  const chunkBase = secondProcessedTotal;
                  const fetchedBase = secondFetchedTotal;
                  const count = await melbetOddsService.prefetchOddsForUpcomingFixtures(
                    chunk.items,
                    0,
                    runtimeConstraints.scraperMaxConcurrency,
                    (processed: number, _total: number, fetchedCount: number) => {
                      if (this.isTerminated(jobId)) return;
                      oddsCaptured = lane1OddsCaptured + fetchedBase + fetchedCount;
                      laneSummaries.melbet = `2nd pass ${oddsCaptured} saved`;
                      this.recordStepAction(
                        jobId,
                        3,
                        'melbet-odds',
                        `Melbet odds second pass: ${chunkBase + processed}/${stillMissingOdds.length} checked (${fetchedBase + fetchedCount} more captured)`,
                        'running'
                      );
                      emitStage3Progress();
                    },
                    {
                      ungated: true,
                      skipPredictionSync: true,
                      shouldStop: () => this.isTerminated(jobId),
                      honorNegativeGameCacheSinceMs: negativeCacheHorizonMs,
                    }
                  );
                  secondProcessedTotal = chunkBase + chunk.items.length;
                  secondFetchedTotal = fetchedBase + count;
                  return count;
                },
                {
                  store: dbChunkStore,
                  shouldStop: () => this.isTerminated(jobId),
                  onHeartbeat: () => this.touchHeartbeat(jobId),
                  onChunkDead: (key, err) =>
                    logSyncError('WARN', 'SCRAPER', `Stage 3 Odds Second-Pass Chunk ${key} dead-lettered`, new Error(err)),
                }
              );
              for (const r of secondRes.results) secondTotal += r.result;
              const secondCount = secondTotal;
              // Assign (not +=): the live callback already folded every
              // captured odd into oddsCaptured, so adding again would
              // double-count.
              oddsCaptured = lane1OddsCaptured + secondCount;
              this.recordStepAction(
                jobId,
                3,
                'melbet-odds',
                `Melbet odds second pass: ${stillMissingOdds.length} still missing, ${secondCount} more captured (${oddsCaptured} total)`,
                'done',
                true
              );
              if (secondRes.dead > 0) {
                loggerService.addLog({
                  level: 'WARN',
                  category: 'SCRAPER',
                  source: 'SyncJobService',
                  message: `Stage 3 odds second pass: ${secondRes.dead} chunk(s) dead-lettered (retried on the next sync)`,
                  details: { jobId, deadChunks: secondRes.deadChunks.map((d) => d.chunkKey) },
                });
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
        try {
          liveScores = await flashscoreScraperService.getLiveScores();
        } catch (liveErr: any) {
          logSyncError('WARN', 'SCRAPER', 'Stage 3 Live Scores Scrape (Skipped)', liveErr);
          liveScores = [];
        }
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
          // No Melbet gate any more (removed 2026-12-31): every
          // unstarted upcoming fixture is predicted, on Melbet or not.
          // The stale-marking / deletion on consecutive Melbet misses
          // is gone with it — a fixture keeps its prediction unless the
          // engine itself skips it.
          let unpredictedUpcoming = getUnstartedUpcomingFixturesForPrediction();
          await yieldToEventLoop();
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
              // No Stage 4 budget any more (removed 2026-12-31): the
              // prediction run goes until every upcoming fixture is
              // predicted or the job terminates. Chunk size 150 stays
              // as a memory control. (The old budget — 300 s floor,
              // 600 ms/fixture, remaining watchdog minus a completion
              // reserve — timed out at ~347 of 1,116 live, because every
              // fixture without cached H2H costs one sequential inline
              // remote fetch at ~1.7 s.)
              //
              // Checkpointed (2026-12-31): predictions run in 50-fixture
              // chunks (syncChunks.ts) instead of one call over the
              // whole slate. A resumed job skips chunks already
              // predicted and continues at the next cursor — previously
              // a resumed Stage 4 re-predicted from the start (~28 min
              // wasted). Each chunk call reuses the precomputed
              // volatilities / rules / calibration from above, and only
              // clears predictions for ITS OWN skipped fixtures
              // (alreadyClearedUpcoming: false), exactly like the single
              // call did for the whole slate.
              const predPlanned = planFixtureChunks('predictions', unpredictedUpcoming, SYNC_CHUNK_PREDICTION_SIZE);
              const predTotal = unpredictedUpcoming.length;
              let predProcessedTotal = 0;
              let predPredictedTotal = 0;
              let predSkippedTotal = 0;
              const predAgg = {
                predictedCount: 0,
                skippedCount: 0,
                melbetOddsCount: 0,
                highData90Count: 0,
                simplexNormalizedCount: 0,
                staleKeptCount: 0,
                thinDataPredictedCount: 0,
                skipReasons: { missingMetadata: 0, errors: 0, matchingMissCohort: 0, matchingMissNameVariant: 0 },
              };
              const predRes = await runChunkedLane(
                jobId,
                'predictions',
                predPlanned,
                async (chunk) => {
                  const chunkBase = predProcessedTotal;
                  const predictedBase = predPredictedTotal;
                  const skippedBase = predSkippedTotal;
                  const r = await ServerEngine.recalculateUpcomingFromDbInChunks(
                    chunk.items,
                    150,
                    (processed, total, predicted, skipped) => {
                      if (this.isTerminated(jobId)) return;
                      const pct =
                        predTotal > 0 ? Math.min(97, Math.round(87 + ((chunkBase + processed) / predTotal) * 10)) : 92;
                      this.recordStepAction(
                        jobId,
                        4,
                        'predictions',
                        `Predicted ${chunkBase + processed}/${predTotal} (${predictedBase + predicted} scored, ${skippedBase + skipped} skipped)`,
                        'running'
                      );
                      this.updateProgress(jobId, {
                        progress: pct,
                        stepIndex: 4,
                        totalSteps: totalStages,
                        currentStep: `Calculating predictions (${chunkBase + processed}/${predTotal} matches)...`,
                        skippedCount: skippedBase + skipped,
                        predictionsCount: predictedBase + predicted,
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
                  );
                  predProcessedTotal = chunkBase + chunk.items.length;
                  predPredictedTotal = predictedBase + r.predictedCount;
                  predSkippedTotal = skippedBase + r.skippedCount;
                  return r;
                },
                {
                  store: dbChunkStore,
                  shouldStop: () => this.isTerminated(jobId),
                  onHeartbeat: () => this.touchHeartbeat(jobId),
                  onChunkDead: (key, err) =>
                    logSyncError('WARN', 'PREDICTION', `Stage 4 Prediction Chunk ${key} dead-lettered`, new Error(err)),
                }
              );
              for (const r of predRes.results) {
                predAgg.predictedCount += r.result.predictedCount;
                predAgg.skippedCount += r.result.skippedCount;
                predAgg.melbetOddsCount += r.result.melbetOddsCount;
                predAgg.highData90Count += r.result.highData90Count;
                predAgg.simplexNormalizedCount += r.result.simplexNormalizedCount;
                predAgg.staleKeptCount += r.result.staleKeptCount;
                predAgg.thinDataPredictedCount += r.result.thinDataPredictedCount;
                predAgg.skipReasons.missingMetadata += r.result.skipReasons.missingMetadata;
                predAgg.skipReasons.errors += r.result.skipReasons.errors;
                predAgg.skipReasons.matchingMissCohort += r.result.skipReasons.matchingMissCohort;
                predAgg.skipReasons.matchingMissNameVariant += r.result.skipReasons.matchingMissNameVariant;
              }
              if (predRes.dead > 0) {
                loggerService.addLog({
                  level: 'WARN',
                  category: 'PREDICTION',
                  source: 'SyncJobService',
                  message: `Stage 4 predictions: ${predRes.dead} chunk(s) dead-lettered (retried on the next sync)`,
                  details: { jobId, deadChunks: predRes.deadChunks.map((d) => d.chunkKey) },
                });
              }
              const predResult = predAgg;
              calculatedPredictionsCount = predResult.predictedCount;
              unpredictedUpcoming.length = 0;
              // Fix 3 (coverage 745/1495) — surface the Stage 4 skip-reason
              // breakdown per run, so the sync log says *why* fixtures were
              // skipped (missing history, errors) instead of just how many.
              loggerService.addLog({
                level: 'INFO',
                category: 'PREDICTION',
                source: 'SyncJob',
                message: `Stage 4 skip reasons: ${predResult.skippedCount} skipped of ${predResult.predictedCount + predResult.skippedCount} — ${predResult.skipReasons.missingMetadata} missing metadata, ${predResult.skipReasons.errors} errors`,
                details: {
                  jobId,
                  predictedCount: predResult.predictedCount,
                  skippedCount: predResult.skippedCount,
                  skipReasons: predResult.skipReasons,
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
          // Post-sync hydration for ALL upcoming matches now (no
          // Melbet allow-list any more — gate removed 2026-12-31).
          hydrationWorkerService.enqueueMissingDataForUpcoming();
        } catch (hydErr: any) {
          logSyncError('WARN', 'ENGINE', 'Stage 4 Post-Sync Hydration Enqueue', hydErr);
        }
      } else {
        completenessService.invalidateCache();
      }
      await yieldToEventLoop();

      const updatedStats = await collectEngineStatsSummary();
      const totalStoredPredictions = updatedStats.predictionsCount;

      const finalMessage = isResetMode
        ? `Sync complete: ${historicalMatchesCount.toLocaleString()} historical, ${upcomingTotal.toLocaleString()} upcoming, ${oddsCaptured.toLocaleString()} odds, ${(calculatedPredictionsCount || totalStoredPredictions).toLocaleString()} predicted`
        : `Sync complete: ${upcomingTotal.toLocaleString()} upcoming, ${oddsCaptured.toLocaleString()} odds, ${standingsSaved.toLocaleString()} standings, ${liveEnrichedCount.toLocaleString()} live`;

      const now = Date.now();
      this.updateProgress(jobId, {
        status: 'COMPLETED',
        progress: 100,
        stepIndex: totalStages,
        totalSteps: totalStages,
        currentStep: 'Completed',
        matchesCount: historicalMatchesCount,
        upcomingCount: upcomingTotal,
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
        message: `4-stage Full Data Sync ${jobId} completed in ${((now - job.startTime) / 1000).toFixed(1)}s (${upcomingTotal} upcoming, ${oddsCaptured} odds, ${standingsSaved} standings, ${liveEnrichedCount} live)`,
        details: {
          stats: updatedStats,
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
      // Stop paced activity from ticking this job's heartbeat now that
      // the job has ended (a later job installs its own listener).
      sharedHostRateLimiter.setActivityListener(null);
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

    // SYNC STALL 120s (2026-12-31): same paced-activity heartbeat as
    // executeJob — the prediction job's odds/H2H hydration lanes are
    // paced too, and must not look stalled either. Cleared in finally.
    sharedHostRateLimiter.setActivityListener(() => this.touchHeartbeat(jobId));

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
      // Stop paced activity from ticking this job's heartbeat now that
      // the job has ended (a later job installs its own listener).
      sharedHostRateLimiter.setActivityListener(null);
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
