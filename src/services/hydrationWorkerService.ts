import { db } from '../core/db.js';
import { isSqliteEnabled, shrinkSqliteMemory } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { isMatchStarted, getFixtureKickoffMs, getUtcDateStr } from '../core/dateUtils.js';
import { isHardExcludedMatch } from '../core/leagueMapper.js';
import { getFixtureSortableDateTime, getLeaguePopularityScore } from '../core/leaguePriority.js';
import { H2H_PARSER_VERSION, isPopulatedH2HMeasurement } from '../core/feedParser.js';
import { ServerEngine } from '../core/serverEngine.js';
import { completenessService, DetailedCompletenessSummary } from '../core/completenessService.js';
import { getIdleMs, getRuntimeMemoryStats, runtimeConstraints } from '../core/runtimeProfile.js';
import { flashscoreScraperService, scraperCircuitBreaker } from './flashscoreScraperService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { fixturesWorkerService } from './fixturesWorkerService.js';
import { invalidatePublicPerformanceCache } from './publicMetricsService.js';
import { loggerService } from './loggerService.js';
import {
  filterFixturesByMelbetAvailabilitySnapshot,
  MELBET_AVAILABILITY_SETTING_KEY,
  MelbetAvailabilitySnapshot,
} from './melbetAvailability.js';
import {
  cleanFixtureId,
  Fixture,
  HydrationTask,
  HydrationTaskType,
  LeagueRegistryEntry,
} from '../core/types.js';

export interface HydrationWorkerStatus {
  running: boolean;
  pausedForSyncJob: boolean;
  lastRunAt: string | null;
  lastError: string | null;
  processedInSession: number;
  repredictedInSession: number;
  queueStats: ReturnType<typeof db.getHydrationQueueStats>;
}

const TWELVE_HOURS_MS = 12 * 3600_000;
const SEVENTY_TWO_HOURS_MS = 72 * 3600_000;
/** Fix 2 (coverage 745/1495) — how often the previously-skipped rescue
 * sweep runs while the queue is still draining (it used to run only when
 * the queue was empty, which never happens with 1,000+ tasks pending). */
const RESCUE_SWEEP_INTERVAL_MS = 10 * 60_000;

function isUnstartedActiveFixture(f?: Fixture | null): boolean {
  if (!f?.id) return false;
  const statusUp = String(f.status || 'SCHEDULED').toUpperCase();
  if (
    statusUp === 'LIVE' ||
    statusUp === 'FINISHED' ||
    statusUp === 'FT' ||
    statusUp === 'AET' ||
    statusUp === 'AP' ||
    statusUp === 'CANCELLED' ||
    statusUp === 'CANCELED' ||
    statusUp === 'POSTPONED'
  ) {
    return false;
  }
  return !isMatchStarted(f);
}

export class HydrationWorkerService {
  private running = false;
  private stopRequested = false;
  private pausedForSyncJob = false;
  private tickInFlight = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pauseCheck: (() => boolean) | null = null;
  private lastRunAt: string | null = null;
  private lastError: string | null = null;
  private processedInSession = 0;
  private repredictedInSession = 0;
  private ticksSinceCompletenessSync = 0;
  private lastVolatilityRefreshAt = 0;
  private tickCount = 0;
  private lastRescueSweepAt = 0;

  public setPauseCheck(fn: () => boolean): void {
    this.pauseCheck = fn;
  }

  public getStatus(): HydrationWorkerStatus {
    return {
      running: this.running,
      pausedForSyncJob: this.pausedForSyncJob,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      processedInSession: this.processedInSession,
      repredictedInSession: this.repredictedInSession,
      queueStats: db.getHydrationQueueStats(),
    };
  }

  /**
   * Scans unstarted upcoming fixtures and populates prioritized hydration_queue tasks
   * for any competition or fixture below >90% data completeness.
   */
  public enqueueMissingDataForUpcoming(options?: {
    forceRequeue?: boolean;
    /**
     * perf/free-tier: when true, only today's fixtures are scanned/enqueued
     * (SQL date filter, not a post-load filter), so a first load after a cold
     * boot hydrates the leagues the user actually sees today; the rest of the
     * fleet hydrates on demand / via an explicit full sync.
     */
    todayOnly?: boolean;
    /**
     * Melbet availability gate: when true, only fixtures a fresh (<24h)
     * availability snapshot says are on Melbet are enqueued. No fresh
     * snapshot (or one recorded with the Melbet-outage fallback) means
     * ungated — previous behaviour.
     */
    onlyMelbetAvailable?: boolean;
    /**
     * Melbet availability gate with an explicit allow-list (the Full Data
     * Sync passes its in-memory available-fixture ids — freshest). Takes
     * precedence over onlyMelbetAvailable.
     */
    onlyFixtureIds?: Set<string>;
  }): { enqueuedCount: number; summary: DetailedCompletenessSummary } {
    if (!isSqliteEnabled()) {
      return {
        enqueuedCount: 0,
        summary: completenessService.getCachedOrComputeSummary(0),
      };
    }

    flashscoreScraperService.seedAndSyncLeagueRegistry();
    const summary = completenessService.evaluateFleetCompleteness({ persist: true, quiet: true });

    let upcoming = db
      .getUpcomingFixtures({
        skipSort: true,
        skipPredictionBlobs: true,
        limit: 10000,
        ...(options?.todayOnly ? { date: getUtcDateStr(0) } : {}),
      })
      .filter(
        (f) =>
          isUnstartedActiveFixture(f) &&
          !isHardExcludedMatch(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)
      );

    // Melbet gate: hydration (H2H / odds / standings / shots follow-ups) only
    // runs for matches on Melbet; the rest stay listed without further scraping.
    if (options?.onlyFixtureIds) {
      const allowed = options.onlyFixtureIds;
      upcoming = upcoming.filter((f) => allowed.has(f.id));
    } else if (options?.onlyMelbetAvailable) {
      const snapshot = db.getAppSettingJson<MelbetAvailabilitySnapshot>(
        MELBET_AVAILABILITY_SETTING_KEY
      );
      upcoming = filterFixturesByMelbetAvailabilitySnapshot(upcoming, snapshot);
    }

    if (upcoming.length === 0) {
      return { enqueuedCount: 0, summary };
    }

    const registryList = db.getLeagueRegistryAll();
    const registryByCode = new Map<string, LeagueRegistryEntry>();
    for (const r of registryList) {
      registryByCode.set(r.leagueCode.toLowerCase(), r);
    }

    const histCountMap = db.getLeagueRegistryMatchCountMap();
    const standingsTables = db.getAllLeagueStandingsTables();
    const standingsLookup = ServerEngine.buildStandingsLookup(standingsTables);
    const nowMs = Date.now();
    const tasksToEnqueue: Array<{
      fixtureId: string;
      taskType: HydrationTaskType;
      targetKey: string;
      priority: number;
      payload?: any;
      forceRequeue?: boolean;
    }> = [];

    const activeLeaguesMap = new Map<
      string,
      {
        leagueCode: string;
        leagueName: string;
        country?: string;
        leagueUrl?: string;
        tournamentId?: string;
        stageId?: string;
        popularity: number;
        fixtures: Fixture[];
        unalignedCount: number;
        hasStandings: boolean;
      }
    >();

    const CHUNK = 150;
    for (let cIdx = 0; cIdx < upcoming.length; cIdx += CHUNK) {
      const slice = upcoming.slice(cIdx, cIdx + CHUNK);
      const sliceIds: string[] = [];
      const sliceFsIds: Array<string | undefined> = new Array(slice.length);
      for (let i = 0; i < slice.length; i++) {
        const f = slice[i];
        const fsId =
          f.flashscoreId ||
          flashscoreScraperService.resolveFlashscoreMatchId(f.id, f.homeTeam, f.awayTeam, f.matchDate) ||
          undefined;
        sliceFsIds[i] = fsId;
        sliceIds.push(f.id);
        if (fsId) sliceIds.push(fsId);
      }

      const cachedH2HMap = db.getBatchPredictionMeasurements(sliceIds);
      const cachedOddsMap = db.getBatchMatchOddsCache(sliceIds);

      for (let i = 0; i < slice.length; i++) {
        const f = slice[i];
        const cleanCode = String(f.league || '').toLowerCase().trim();
        if (!cleanCode || cleanCode === 'all') continue;

        const reg = registryByCode.get(cleanCode);
        const fsId = sliceFsIds[i];
        const pop = getLeaguePopularityScore(f.league, f.leagueName, f.stage);

        let leagueEntry = activeLeaguesMap.get(cleanCode);
        if (!leagueEntry) {
          const resolvedStandings = ServerEngine.resolveStandingsForFixture(
            { ...f, leagueUrl: f.leagueUrl || reg?.flashscoreUrl },
            standingsLookup
          );
          leagueEntry = {
            leagueCode: cleanCode,
            leagueName: reg?.leagueName || f.leagueName || cleanCode,
            country: reg?.country,
            leagueUrl: f.leagueUrl || reg?.flashscoreUrl,
            tournamentId: reg?.flashscoreTournamentId,
            stageId: reg?.flashscoreStageId,
            popularity: pop,
            fixtures: [],
            unalignedCount: 0,
            hasStandings: Boolean(resolvedStandings && resolvedStandings.table?.some((r) => r.played > 0)),
          };
          activeLeaguesMap.set(cleanCode, leagueEntry);
        }
        leagueEntry.fixtures.push(f);
        if (!fsId) leagueEntry.unalignedCount++;
        if (pop > leagueEntry.popularity) leagueEntry.popularity = pop;

        const cleanId = cleanFixtureId(f.id);
        if (!cleanId) continue;

        const kickoffMs = getFixtureKickoffMs(f);
        const msUntilKickoff = kickoffMs ? kickoffMs - nowMs : 48 * 3600_000;
        const isImminent48h = msUntilKickoff >= -15 * 60_000 && msUntilKickoff <= 48 * 3600_000;
        const isWithin72h = msUntilKickoff >= -15 * 60_000 && msUntilKickoff <= SEVENTY_TWO_HOURS_MS;
        const imminenceBoost = isImminent48h ? 120 : isWithin72h ? 60 : 0;
        const popBoost = Math.round(pop / 10);
        const completenessBoost = (f.completenessScore ?? 0) < 0.7 ? 90 : (f.completenessScore ?? 0) < 0.9 ? 45 : 0;

        // Per-fixture H2H hydration
        const cachedH2H =
          cachedH2HMap.get(cleanId) ||
          cachedH2HMap.get(f.id) ||
          (fsId ? cachedH2HMap.get(fsId) : undefined);
        const h2hNeedsHydration =
          !cachedH2H ||
          !isPopulatedH2HMeasurement(cachedH2H) ||
          (cachedH2H.parserVersion ?? 0) < H2H_PARSER_VERSION ||
          ((cachedH2H.homeRecentMatches?.length ?? 0) < 6 && Boolean(fsId)) ||
          ((cachedH2H.awayRecentMatches?.length ?? 0) < 6 && Boolean(fsId));

        if (h2hNeedsHydration) {
          tasksToEnqueue.push({
            fixtureId: f.id,
            taskType: 'H2H',
            targetKey: cleanId,
            priority: 520 + imminenceBoost + popBoost + completenessBoost,
            payload: { cleanId, fsId },
            forceRequeue: options?.forceRequeue,
          });
        }

        // Per-fixture Melbet Odds hydration
        const cachedOdds = cachedOddsMap.get(cleanId) || cachedOddsMap.get(f.id) || f.marketOdds;
        const oddsNeedsHydration =
          !cachedOdds ||
          cachedOdds.provider !== 'MELBET' ||
          melbetOddsService.isCachedOddsExpired(cachedOdds, {
            matchDate: f.matchDate,
            kickOffTime: f.kickOffTime,
            timestamp: f.timestamp,
            status: f.status,
          });

        if (oddsNeedsHydration) {
          tasksToEnqueue.push({
            fixtureId: f.id,
            taskType: 'ODDS',
            targetKey: cleanId,
            priority: 510 + imminenceBoost + popBoost + completenessBoost,
            payload: { cleanId },
            forceRequeue: options?.forceRequeue,
          });
        }
      }

      cachedH2HMap.clear();
      cachedOddsMap.clear();
    }

    // League-level structural tasks (ARCHIVE, FIXTURES, STANDINGS, SHOTS)
    for (const league of activeLeaguesMap.values()) {
      const reg = registryByCode.get(league.leagueCode);
      const histCount = histCountMap.get(league.leagueCode) || 0;
      const popPriorityBoost = Math.round(league.popularity / 18);
      const lastArchMs = reg?.lastArchiveSyncedAt ? Date.parse(reg.lastArchiveSyncedAt) : 0;
      const noStandingsUntilMs = reg?.noStandingsUntil ? Date.parse(reg.noStandingsUntil) : 0;

      if (histCount < 25 && (!lastArchMs || nowMs - lastArchMs > TWELVE_HOURS_MS)) {
        tasksToEnqueue.push({
          fixtureId: `league:${league.leagueCode}`,
          taskType: 'ARCHIVE',
          targetKey: league.leagueCode,
          priority: 890 + popPriorityBoost + Math.min(40, league.fixtures.length * 4),
          payload: {
            leagueCode: league.leagueCode,
            leagueName: league.leagueName,
            country: league.country,
            flashscoreUrl: league.leagueUrl,
          },
          forceRequeue: options?.forceRequeue,
        });
      }

      // Upcoming fixture discovery runs strictly inside the manual Full Sync process.

      if (!league.hasStandings && !(noStandingsUntilMs > nowMs)) {
        tasksToEnqueue.push({
          fixtureId: `league:${league.leagueCode}`,
          taskType: 'STANDINGS',
          targetKey: league.leagueCode,
          priority: 855 + popPriorityBoost + Math.min(30, league.fixtures.length * 3),
          payload: {
            leagueCode: league.leagueCode,
            leagueName: league.leagueName,
            country: league.country,
            flashscoreUrl: league.leagueUrl,
            tournamentId: league.tournamentId,
            stageId: league.stageId,
          },
          forceRequeue: options?.forceRequeue,
        });
      }

      const teamNames = Array.from(
        new Set(league.fixtures.flatMap((fx) => [fx.homeTeam, fx.awayTeam]).filter(Boolean))
      );
      if (teamNames.length > 0) {
        const missingShotTargets = db.getRecentFinishedMatchesMissingShotsForTeams(teamNames, 8);
        if (missingShotTargets.length > 0) {
          tasksToEnqueue.push({
            fixtureId: `league:${league.leagueCode}`,
            taskType: 'SHOTS',
            targetKey: league.leagueCode,
            priority: 360 + popPriorityBoost,
            payload: {
              leagueCode: league.leagueCode,
            },
            forceRequeue: options?.forceRequeue,
          });
        }
      }
    }

    const enqueuedCount = db.enqueueHydrationTasks(tasksToEnqueue);
    if (tasksToEnqueue.length > 0) {
      loggerService.addLog({
        level: 'INFO',
        category: 'SCRAPER',
        source: 'HydrationWorker',
        message: `Queued ${tasksToEnqueue.length} background hydration tasks (${enqueuedCount} updated/inserted) — current completeness: ${summary.report.avgCompletenessPct}% avg, ${summary.report.highData90PlusPct}% >=90%`,
      });
    }

    return { enqueuedCount, summary };
  }

  public start(): void {
    if (!isSqliteEnabled() || !isScrapingEnabled()) return;
    this.stopRequested = false;
    if (this.running) {
      if (!this.timer && !this.tickInFlight) {
        this.scheduleNextTick(500);
      }
      return;
    }
    this.running = true;
    this.lastError = null;
    this.scheduleNextTick(600);
  }

  public resumeIfPending(): void {
    if (!isSqliteEnabled() || !isScrapingEnabled()) return;
    try {
      const stats = db.getHydrationQueueStats();
      if (stats.pending > 0 || stats.inProgress > 0) {
        this.start();
        return;
      }
      // On constrained Railway/low-memory containers, do not scan & enqueue the
      // entire upcoming fleet automatically on every cold boot. Enqueue today's
      // fixtures only (SQL date filter) so the first load hydrates what the
      // user sees today; the rest waits for an explicit sync job or
      // user-triggered action.
      if (runtimeConstraints.isLowMemoryMode) {
        this.enqueueMissingDataForUpcoming({ todayOnly: true, onlyMelbetAvailable: true });
        const refreshedStats = db.getHydrationQueueStats();
        if (refreshedStats.pending > 0) {
          this.start();
        }
        return;
      }
      const upcomingCount = db.getUpcomingFixturesCount();
      if (upcomingCount > 0) {
        const summary = completenessService.evaluateFleetCompleteness({ persist: true, quiet: true });
        if (summary.report.totalUpcoming > 0 && summary.report.highData90PlusCount < summary.report.totalUpcoming) {
          this.enqueueMissingDataForUpcoming({ onlyMelbetAvailable: true });
          const refreshedStats = db.getHydrationQueueStats();
          if (refreshedStats.pending > 0) {
            this.start();
          }
        }
      }
    } catch (err: any) {
      this.lastError = err?.message || String(err);
    }
  }

  public stop(): void {
    this.stopRequested = true;
    this.running = false;
    this.pausedForSyncJob = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running || this.stopRequested) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runTick();
    }, delayMs);
    if (typeof (this.timer as any)?.unref === 'function') {
      (this.timer as any).unref();
    }
  }

  private parsePayload(task: HydrationTask): any {
    if (!task.payloadJson) return {};
    try {
      return JSON.parse(task.payloadJson);
    } catch {
      return {};
    }
  }

  private async runTick(): Promise<void> {
    if (this.tickInFlight || !this.running || this.stopRequested) return;
    if (!isSqliteEnabled() || !isScrapingEnabled()) {
      this.stop();
      return;
    }

    if (this.pauseCheck?.()) {
      this.pausedForSyncJob = true;
      this.scheduleNextTick(4000);
      return;
    }
    this.pausedForSyncJob = false;

    if (scraperCircuitBreaker.getStatus().state === 'OPEN') {
      this.scheduleNextTick(15_000);
      return;
    }

    if (runtimeConstraints.isLowMemoryMode && getIdleMs() >= runtimeConstraints.idlePauseBackgroundMs) {
      // Yield cleanly while app has no user traffic so Railway can stabilize or sleep without burning CPU/network.
      this.scheduleNextTick(60_000);
      return;
    }

    const memBefore = getRuntimeMemoryStats();
    if (memBefore.rssMB >= memBefore.ramBudgetMB * runtimeConstraints.softTrimRssRatio) {
      fixturesWorkerService.trimIdleMemory();
      melbetOddsService.trimIdleCaches(true);
      ServerEngine.invalidateHistoricalUniverseCache();
      completenessService.invalidateCache();
      shrinkSqliteMemory(true);
      if (typeof global.gc === 'function') {
        try {
          global.gc();
        } catch {}
      }
      this.scheduleNextTick(20_000);
      return;
    }

    this.tickInFlight = true;
    let nextDelayMs = runtimeConstraints.isLowMemoryMode ? 5000 : 1400;

    try {
      const batchLimit = runtimeConstraints.hydrationBatchLimit;
      this.tickCount++;
      // Fix 2 (coverage 745/1495) — ODDS is the bottleneck (620 pending at
      // the 745/1495 snapshot) and odds gates eligibility, so on alternate
      // ticks claim ODDS tasks first. Falls back to the normal priority
      // order when no ODDS tasks are pending, and odd ticks use the normal
      // order, so other task types are never starved.
      let tasks: HydrationTask[];
      if (this.tickCount % 2 === 0) {
        tasks = db.claimNextHydrationTasks(batchLimit, ['ODDS']);
        if (tasks.length === 0) tasks = db.claimNextHydrationTasks(batchLimit);
      } else {
        tasks = db.claimNextHydrationTasks(batchLimit);
      }
      this.lastRunAt = new Date().toISOString();

      if (tasks.length === 0) {
        if (this.processedInSession > 0) {
          // Fix 9 — re-gate fixtures skipped in earlier runs now that
          // hydration has landed (same tick, no new loop), then record
          // the per-sync skip numbers. There is no time-series table
          // for these yet — the snapshot below is persisted via the log
          // (loggerService) and per-fixture completeness scores; a
          // queryable skip-rate history needs a new table (not added).
          await this.repredictUpgradedFixtures(new Set(), new Set(), {
            includePreviouslySkipped: true,
          });
          const summary = completenessService.evaluateFleetCompleteness({ persist: true, quiet: true });
          loggerService.addLog({
            level: 'INFO',
            category: 'PREDICTION',
            source: 'HydrationWorker',
            message: `Post-hydration skip-rate snapshot: ${summary.report.eligible70PlusPct}% scoring >=70%, ${summary.report.highData90PlusPct}% >=90%, avg ${summary.report.avgCompletenessPct}% across ${summary.report.totalUpcoming} upcoming; pillars odds ${summary.report.pillars.melbetOddsPct}% / H2H ${summary.report.pillars.h2hPct}% / standings ${summary.report.pillars.standingsPct}% / context ${summary.report.pillars.contextPct}%`,
            details: {
              report: summary.report,
              topMissingLeagues: summary.topMissingLeagues.slice(0, 10),
            },
          });
          try {
            ServerEngine.invalidateHistoricalUniverseCache();
            ServerEngine.ensureVolatilitiesAndRulesFresh();
          } catch {}
          melbetOddsService.trimIdleCaches();
        }
        db.clearCompletedHydrationTasks(24);
        this.running = false;
        this.tickInFlight = false;
        return;
      }

      const touchedFixtureIds = new Set<string>();
      const touchedLeagueCodes = new Set<string>();

      for (const task of tasks) {
        if (this.stopRequested || !isSqliteEnabled() || !isScrapingEnabled() || this.pauseCheck?.()) {
          db.completeHydrationTask(task.id, 'PENDING');
          continue;
        }

        try {
          const outcome = await this.executeSingleTask(task);
          this.processedInSession++;
          if (outcome.status === 'COMPLETED') {
            db.completeHydrationTask(task.id, 'COMPLETED');
            if (outcome.fixtureId) touchedFixtureIds.add(outcome.fixtureId);
            if (outcome.leagueCode) touchedLeagueCodes.add(outcome.leagueCode);
          } else if (outcome.status === 'SKIPPED') {
            db.completeHydrationTask(task.id, 'SKIPPED', outcome.reason);
          } else {
            const finalStatus = task.attempts >= 3 ? 'FAILED' : 'PENDING';
            const backoffMs = finalStatus === 'PENDING' ? Math.min(30 * 60_000, Math.pow(2, task.attempts) * 30_000) : undefined;
            db.completeHydrationTask(task.id, finalStatus, outcome.reason, backoffMs);
          }
        } catch (taskErr: any) {
          const msg = taskErr?.message || String(taskErr);
          this.lastError = msg;
          const finalStatus = task.attempts >= 3 ? 'FAILED' : 'PENDING';
          const backoffMs = finalStatus === 'PENDING' ? Math.min(30 * 60_000, Math.pow(2, task.attempts) * 30_000) : undefined;
          db.completeHydrationTask(task.id, finalStatus, msg, backoffMs);
        }

        // Cooperative micro-yield between individual tasks
        await new Promise((r) => setTimeout(r, 40));
      }

      if (touchedLeagueCodes.size > 0) {
        try {
          ServerEngine.invalidateHistoricalUniverseCache();
          const now = Date.now();
          if (!runtimeConstraints.isLowMemoryMode || now - this.lastVolatilityRefreshAt >= 15 * 60_000) {
            this.lastVolatilityRefreshAt = now;
            ServerEngine.ensureVolatilitiesAndRulesFresh();
          }
        } catch {}
      }

      if (touchedFixtureIds.size > 0 || touchedLeagueCodes.size > 0) {
        await this.repredictUpgradedFixtures(touchedFixtureIds, touchedLeagueCodes);
      }

      // Fix 2 (coverage 745/1495) — the previously-skipped rescue sweep
      // used to run only when the queue was empty, which never happens
      // while 1,000+ tasks are pending (~4–5 h drain at the observed rate).
      // Run it at most once per 10 minutes regardless of queue size, so
      // eligible-but-unpredicted fixtures are rescued while the queue is
      // still draining instead of waiting for a full drain.
      if (Date.now() - this.lastRescueSweepAt >= RESCUE_SWEEP_INTERVAL_MS) {
        this.lastRescueSweepAt = Date.now();
        await this.repredictUpgradedFixtures(new Set(), new Set(), {
          includePreviouslySkipped: true,
        });
      }

      this.ticksSinceCompletenessSync++;
      const completenessSyncInterval = runtimeConstraints.isLowMemoryMode ? 12 : 6;
      if (this.ticksSinceCompletenessSync >= completenessSyncInterval) {
        this.ticksSinceCompletenessSync = 0;
        completenessService.evaluateFleetCompleteness({ persist: true, quiet: true });
      }
    } catch (tickErr: any) {
      this.lastError = tickErr?.message || String(tickErr);
      nextDelayMs = 6000;
    } finally {
      this.tickInFlight = false;
      if (this.running && !this.stopRequested) {
        this.scheduleNextTick(nextDelayMs);
      }
    }
  }

  private async executeSingleTask(
    task: HydrationTask
  ): Promise<{ status: 'COMPLETED' | 'SKIPPED' | 'RETRY'; reason?: string; fixtureId?: string; leagueCode?: string }> {
    const payload = this.parsePayload(task);

    const sanitizeFlashscorePath = (raw: unknown): string | null => {
      if (!raw) return null;
      let clean = String(raw).trim().replace(/^https?:\/\/(?:www\.)?flashscore\.[a-z.]+/i, '');
      if (!clean.startsWith('/')) clean = `/${clean}`;
      clean = clean.replace(/\/{2,}/g, '/');
      clean = clean.replace(/\/+(?:standings|results|fixtures|archive)\/?$/i, '/');
      if (!clean.endsWith('/')) clean = `${clean}/`;
      return /^\/football\/[a-z0-9-]+(?:\/[a-z0-9-]+){1,3}\/$/i.test(clean) ? clean.toLowerCase() : null;
    };

    if (task.taskType === 'ARCHIVE') {
      const leagueCode = String(payload.leagueCode || task.targetKey || '').toLowerCase().trim();
      const leagueName = String(payload.leagueName || leagueCode);
      const country = payload.country ? String(payload.country) : undefined;
      let basePath: string | null = sanitizeFlashscorePath(payload.flashscoreUrl);
      if (!basePath) {
        basePath = sanitizeFlashscorePath(
          await flashscoreScraperService.discoverFlashscoreTournamentPath(country, leagueName, leagueCode)
        );
      }
      if (!basePath) {
        return { status: 'SKIPPED', reason: `No Flashscore URL discovered for archive ${leagueCode}` };
      }
      const resultsPath = `${basePath.replace(/\/+(?:results\/?)?$/i, '')}/results/`;
      // U4 (2027-01-02): scrapeLeagueArchive now returns
      // { matches, pagesOk }; this on-demand task uses the matches
      // only (it does not consult/write the archive-empty markers —
      // those gate the Full Sync backfill crawl, not a queued
      // per-league task).
      const { matches } = await flashscoreScraperService.scrapeLeagueArchive(resultsPath, leagueCode, 2, false);
      if (matches.length > 0 && isSqliteEnabled()) {
        db.insertHistoricalMatches(matches);
        const prevCount =
          db.getLeagueRegistryAll().find((r) => r.leagueCode.toLowerCase() === leagueCode)?.archiveMatchesCount || 0;
        db.upsertLeagueRegistryBatch([
          {
            leagueKey: leagueCode,
            leagueCode,
            leagueName,
            country,
            flashscoreUrl: basePath,
            lastArchiveSyncedAt: new Date().toISOString(),
            archiveMatchesCount: Math.max(prevCount, matches.length),
          },
        ]);
        ServerEngine.invalidateHistoricalUniverseCache();
        return { status: 'COMPLETED', leagueCode };
      }
      return {
        status: 'SKIPPED',
        reason: `No archive results returned for ${leagueCode} (${resultsPath})`,
        leagueCode,
      };
    }

    if (task.taskType === 'FIXTURES') {
      return {
        status: 'SKIPPED',
        reason: 'Upcoming fixture fetching is restricted to the manual Full Sync process',
      };
    }

    if (task.taskType === 'STANDINGS') {
      const leagueCode = String(payload.leagueCode || task.targetKey || '').toLowerCase().trim();
      const table = await flashscoreScraperService.fetchAndSaveLeagueStandings({
        leagueCode,
        leagueName: payload.leagueName,
        country: payload.country,
        leagueUrl: payload.flashscoreUrl,
        tournamentId: payload.tournamentId,
        tournamentStageId: payload.stageId,
      });
      if (!table || !table.table || table.table.length === 0) {
        return { status: 'SKIPPED', reason: 'No standings table available for competition' };
      }
      return { status: 'COMPLETED', leagueCode };
    }

    if (task.taskType === 'SHOTS') {
      const leagueCode = String(payload.leagueCode || task.targetKey || '').toLowerCase().trim();
      const leagueFixtures = db
        .getUpcomingFixtures({ league: leagueCode, skipSort: true, skipPredictionBlobs: true, limit: 100 })
        .filter((f) => isUnstartedActiveFixture(f));
      if (leagueFixtures.length === 0) {
        return { status: 'SKIPPED', reason: 'No active unstarted fixtures in league for shot enrichment' };
      }
      const enriched = await flashscoreScraperService.enrichHistoricalShotStatsForUpcomingTeams(
        leagueFixtures,
        18,
        3,
        {
          fixtureWindowLimit: 40,
          shouldStop: () => this.stopRequested || !isScrapingEnabled() || Boolean(this.pauseCheck?.()),
        }
      );
      if (enriched > 0) {
        ServerEngine.invalidateHistoricalUniverseCache();
      }
      return {
        status: enriched > 0 ? 'COMPLETED' : 'SKIPPED',
        reason: enriched === 0 ? 'No shot telemetry returned' : undefined,
        leagueCode,
      };
    }

    // Per-fixture tasks: H2H, ODDS
    const fixture = db.getFixtureById(task.fixtureId);
    if (!fixture || !isUnstartedActiveFixture(fixture)) {
      return { status: 'SKIPPED', reason: 'Fixture missing or already started/finished' };
    }

    if (task.taskType === 'H2H') {
      const h2h = await flashscoreScraperService.getMatchHeadToHead(
        fixture.id,
        fixture.homeTeam,
        fixture.awayTeam,
        { div: fixture.league, leagueName: fixture.leagueName, stage: fixture.stage }
      );
      if (isPopulatedH2HMeasurement(h2h)) {
        return { status: 'COMPLETED', fixtureId: fixture.id };
      }
      return { status: 'RETRY', reason: 'H2H feed empty or unavailable' };
    }

    if (task.taskType === 'ODDS') {
      const odds = await melbetOddsService.fetchMatchOdds(fixture.id, {
        homeTeam: fixture.homeTeam,
        awayTeam: fixture.awayTeam,
        matchDate: fixture.matchDate,
        kickOffTime: fixture.kickOffTime,
        timestamp: fixture.timestamp,
        leagueName: fixture.leagueName || fixture.league,
        status: fixture.status,
        forceRefresh: true,
      });
      if (odds) {
        return { status: 'COMPLETED', fixtureId: fixture.id };
      }
      return { status: 'RETRY', reason: 'Melbet odds not found on upstream' };
    }

    return { status: 'SKIPPED', reason: 'Unsupported task type' };
  }

  /**
   * Re-evaluates touched unstarted matches and automatically calculates/upgrades predictions
   * whenever a match has no prediction yet, completeness reaches >=90%, or jumps by >=10%.
   * Never touches LIVE, started, or FINISHED matches.
   * Fix 9 — with `includePreviouslySkipped`, also re-predicts fixtures
   * that were skipped in earlier runs (no prediction yet) so hydration
   * landing late still rescues them instead of waiting for the next
   * full sync. (The 70% gate is gone, so "previously skipped" just
   * means "no prediction yet" — there is no score threshold to cross.)
   */
  private async repredictUpgradedFixtures(
    touchedFixtureIds: Set<string>,
    touchedLeagueCodes: Set<string>,
    options?: { includePreviouslySkipped?: boolean }
  ): Promise<void> {
    if (!isSqliteEnabled() || this.stopRequested || this.pauseCheck?.()) return;

    const allUnstarted = db
      .getUpcomingFixturesForPrediction()
      .filter((f) => isUnstartedActiveFixture(f));

    if (allUnstarted.length === 0) return;

    const candidateFixtures = allUnstarted
      .filter((f) => {
        if (touchedFixtureIds.has(f.id)) return true;
        const lCode = (f.league || '').toLowerCase().trim();
        if (lCode && touchedLeagueCodes.has(lCode)) return true;
        if (options?.includePreviouslySkipped) {
          const hasPred = Boolean((f as any)._hasExistingPrediction) || Boolean(f.prediction);
          if (!hasPred) return true;
        }
        return false;
      })
      .sort((a, b) => getFixtureSortableDateTime(a) - getFixtureSortableDateTime(b))
      // Fix 2 (coverage 745/1495) — the low-memory repredict cap was 25,
      // so each tick could rescue at most 25 fixtures while 190–250
      // eligible matches waited. Raised to 100 (low-memory) / 120; still
      // bounded per tick so the Free tier is not overloaded.
      .slice(0, runtimeConstraints.isLowMemoryMode ? 100 : 120);

    if (candidateFixtures.length === 0) return;

    const candidateIds: string[] = [];
    for (const f of candidateFixtures) {
      candidateIds.push(f.id);
      const fsId =
        f.flashscoreId ||
        flashscoreScraperService.resolveFlashscoreMatchId(f.id, f.homeTeam, f.awayTeam, f.matchDate);
      if (fsId) candidateIds.push(fsId);
    }
    const cachedH2HMap = db.getBatchPredictionMeasurements(candidateIds);
    const cachedOddsMap = db.getBatchMatchOddsCache(candidateIds);
    const allMatches = ServerEngine.getUnifiedHistoricalUniverse();
    const standingsLookup = ServerEngine.buildStandingsLookup(db.getAllLeagueStandingsTables());

    const leagueCountCache = new Map<string, number>();
    const targetsToRepredict: Fixture[] = [];
    let previouslySkippedTargets = 0;
    const completenessUpdates: Array<{
      id: string;
      flashscoreId?: string;
      completenessScore?: number;
    }> = [];

    for (const f of candidateFixtures) {
      const cleanId = cleanFixtureId(f.id);
      const fsId =
        f.flashscoreId ||
        flashscoreScraperService.resolveFlashscoreMatchId(f.id, f.homeTeam, f.awayTeam, f.matchDate) ||
        undefined;
      const cachedOdds =
        cachedOddsMap.get(cleanId) ||
        cachedOddsMap.get(f.id) ||
        (f.marketOdds?.provider === 'MELBET' ? f.marketOdds : undefined);
      const cachedH2H =
        cachedH2HMap.get(cleanId) ||
        cachedH2HMap.get(f.id) ||
        (fsId ? cachedH2HMap.get(fsId) : undefined) ||
        null;

      const fWithOdds = cachedOdds ? { ...f, marketOdds: cachedOdds } : f;
      const standingsTable = ServerEngine.resolveStandingsForFixture(fWithOdds, standingsLookup);
      const availability = ServerEngine.calculateDataAvailability(
        fWithOdds,
        allMatches,
        cachedH2H,
        { leagueCountCache, standingsTable, quiet: true }
      );

      const prevScore = typeof f.completenessScore === 'number' ? f.completenessScore : 0;
      const hasExistingPred = Boolean((f as any)._hasExistingPrediction) || Boolean(f.prediction);

      completenessUpdates.push({
        id: f.id,
        flashscoreId: fsId,
        completenessScore: availability.score,
      });

      const needsPrediction = !hasExistingPred;
      const crossed90 = prevScore < 0.9 && availability.score >= 0.9;
      const jumped10 = availability.score - prevScore >= 0.1;

      if (needsPrediction || crossed90 || jumped10) {
        targetsToRepredict.push(f);
        // Fix 9 — how many of these were previously skipped (no
        // prediction) and are now rescued by hydration.
        if (!hasExistingPred) previouslySkippedTargets++;
      }
    }

    if (completenessUpdates.length > 0) {
      db.updateUpcomingFixturesAlignmentAndCompletenessBatch(completenessUpdates);
    }

    if (targetsToRepredict.length > 0 && !this.stopRequested && !this.pauseCheck?.()) {
      const res = await ServerEngine.recalculateUpcomingFromDbInChunks(
        targetsToRepredict,
        40,
        undefined,
        {
          // Fix 4 — enable the prediction loop's own H2H fetch for
          // fixtures whose H2H missed the 450-fixture prefetch. Bounded
          // by the repredict target list (<= 25 low-memory / 80).
          skipRemoteH2H: false,
          alreadyClearedUpcoming: false,
          collectFixtures: false,
          shouldCancel: () => this.stopRequested || Boolean(this.pauseCheck?.()),
        }
      );

      this.repredictedInSession += res.predictedCount;
      fixturesWorkerService.invalidate();
      invalidatePublicPerformanceCache();
      completenessService.invalidateCache();

      if (res.predictedCount > 0) {
        loggerService.addLog({
          level: 'SUCCESS',
          category: 'PREDICTION',
          source: 'HydrationWorker',
          message: `Auto-repredicted ${res.predictedCount} upgraded unstarted matches after background hydration${previouslySkippedTargets > 0 ? ` (incl. ${previouslySkippedTargets} previously skipped)` : ''}`,
        });
      }
    }
  }
}

export const hydrationWorkerService = new HydrationWorkerService();
