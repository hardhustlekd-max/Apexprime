import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { createEmptyFeaturedEvaluationSummary, featuredTipsDb } from '../core/featuredTipsDb.js';
import { leaguePerformanceDb } from '../core/leaguePerformanceDb.js';
import { createEmptyValueEdgeSummary, valueEdgeDb } from '../core/valueEdgeDb.js';
import { DbMutationDomain, FIXTURE_DELETIONS_WIPE_SENTINEL, getSqliteGateState, isSqliteEnabled, registerDbMutationListener, sqliteDb } from '../core/sqliteClient.js';
import { getScrapingGateState, isScrapingEnabled } from '../core/scrapingGate.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import {
  cleanFixtureId,
  DEFAULT_ENGINE_SETTINGS,
  FavoriteLeagueEntry,
  FeaturedGateFunnel,
  FeaturedSlateDiagnostics,
  FeaturedTipComboOptionDTO,
  FeaturedTipDTO,
  FeaturedTipLegRecord,
  FeaturedTipsResponse,
  Fixture,
  LeagueOptionDTO,
  MarketOption,
  ScrapedMarketOdds,
  StandingsCatalogItem,
} from '../core/types.js';
import {
  buildTotalOddsAccumulators,
  computePickEfficiencyScore,
  QualifiedPredictionPick,
  TOTAL_ODDS_CATEGORY_SPECS,
  TOTAL_ODDS_MIN_MELBET_ODD,
  TOTAL_ODDS_MIN_PREDICTION_PROB,
  TotalOddsCandidateFixture,
} from '../core/featuredAccumulatorBuilder.js';
import {
  applyMarketCalibration,
  getEmpiricalMarketCalibration,
} from '../core/featuredCalibration.js';
import { ApexEngine } from '../core/poisson.js';
import { inferEffectiveMinDepthFromPrediction } from '../core/poissonMarkets.js';
import { resolveTierRuleFallback } from '../core/leagueRules.js';
import { getFixtureKickoffMs, getFixtureUtcDate, getUtcDateStr, isMatchStarted, matchesResolvedDateFilter, normalizeDateStr, resolveDateFilter } from '../core/dateUtils.js';
import { cleanStr, getLeagueAliases, isHardExcludedMatch, isSimulationLeague, matchesLeague } from '../core/leagueMapper.js';
import {
  CompetitionContext,
  resolveFixtureAlignment,
  resolveTeamCohort,
  teamMatchScore,
} from '../core/feedParser.js';
import { isFavoriteLeagueMatch, matchesAnyFavoriteLeague } from '../core/favoriteLeagues.js';
import {
  extractMostLosingRefs,
  extractTopWinningRefs,
  matchesMostLosingLeagueRefs,
  matchesTopWinningLeagueRefs,
  MostLosingLeagueRef,
  TopWinningLeagueInput,
  TopWinningLeagueRef,
  TopWinningLeagueStat,
} from '../core/topWinningLeagues.js';
import { getCanonicalLeagues } from '../core/canonicalLeagues.js';
import {
  getFixtureSortableDateTime,
  getLeaguePopularityScore,
  sortFixturesByPopularityInPlace,
} from '../core/leaguePriority.js';
import {
  getHistoryMarketCategory,
  isCoinFlipMarketKey,
  isDisallowedMarketKey,
  normalizeMarketKey,
} from '../core/marketEvaluator.js';
import { flashscoreScraperService } from './flashscoreScraperService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { LiveScore } from '../providers/types.js';

import {
  classifyFixtureDelta,
  deltaSinceToIso,
  DELTA_MAX_ROWS,
  FixturesDeltaResponse,
} from '../core/fixtureDelta.js';
import {
  buildGroupsForFixtures,
  buildSlimFixture,
  CachedSerializedResponse,
  extractMelbetOddsServer,
  makeEtag,
  MarketFilterOption,
  normTeamKey,
  resolveMarketPickForMarkets,
  SortByOption,
  sortFixturesForQuery,
  WorkerIndexedRecord,
  WorkerQueryParams,
} from './fixturesWorkerHelpers.js';

export { extractMelbetOddsServer };
export type { SortByOption, MarketFilterOption, WorkerQueryParams };

class FixturesWorkerService {
  private indexBuiltAt = 0;
  private indexPromise: Promise<void> | null = null;
  private indexVersion = 0;
  private indexBuiltVersion = -1;
  private indexBuildStartedVersion = -1;

  private records: WorkerIndexedRecord[] = [];
  private byCleanId = new Map<string, WorkerIndexedRecord>();
  private byTeamPair = new Map<string, WorkerIndexedRecord>();

  private queryCache = new Map<string, CachedSerializedResponse>();
  private historyQueryCache = new Map<string, CachedSerializedResponse>();
  private historyQueryInFlight = new Map<string, Promise<{ jsonPayload: string; etag: string }>>();
  private featuredTipsCache: CachedSerializedResponse | null = null;
  private featuredTipsByRangeCache = new Map<string, CachedSerializedResponse>();
  private featuredEvaluationCache: CachedSerializedResponse | null = null;
  private valueEdgeEvaluationCache: CachedSerializedResponse | null = null;
  private leaguesCatalogCache: CachedSerializedResponse | null = null;
  private standingsCatalogCache: CachedSerializedResponse | null = null;
  private liveQueryCache = new Map<string, CachedSerializedResponse>();

  private liveScoresCache: { scores: LiveScore[]; fetchedAt: number; signature: string } | null = null;
  private liveScoresPromise: Promise<LiveScore[]> | null = null;
  private prewarmPromise: Promise<void> | null = null;

  // perf/free-tier (stale-while-revalidate): last good /api/fixtures payload per
  // fully-determined query, served immediately while a fresh build runs in the
  // background. Entries are capped and age-limited (10 min); any DB mutation
  // that clears queryCache also clears these (see clearStaleFixtures()).
  private staleQueryCache = new Map<string, CachedSerializedResponse>();
  private staleRefreshInFlight = new Map<string, Promise<unknown>>();
  private readonly STALE_MAX_AGE_MS = 10 * 60 * 1000;
  private readonly STALE_MAX_ENTRIES = 8;

  private clearStaleFixtures(): void {
    this.staleQueryCache.clear();
  }

  private readonly INDEX_TTL_MS = runtimeConstraints.isLowMemoryMode ? 2 * 60 * 1000 : 5 * 60 * 1000;
  private readonly QUERY_CACHE_MAX = runtimeConstraints.workerQueryCacheMax;
  private readonly HISTORY_QUERY_CACHE_MAX = runtimeConstraints.workerHistoryQueryCacheMax;
  private readonly LIVE_QUERY_CACHE_MAX = runtimeConstraints.workerLiveQueryCacheMax;
  private readonly RESPONSE_CACHE_MAX_BYTES = runtimeConstraints.workerResponseCacheMaxBytes;
  private readonly MAX_SINGLE_CACHE_ENTRY_BYTES = runtimeConstraints.workerMaxSingleEntryBytes;
  private readonly LIVE_SCORES_TTL_MS = 8 * 1000; // 8s live cache deduplicates concurrent pollers while keeping 10s polls fresh

  /**
   * Releases transient worker caches and materialized fixture index during idle periods
   * to keep Railway Free container RSS comfortably below 505 MB. Rebuilds transparently on next request.
   */
  public trimIdleMemory(): void {
    this.indexBuiltAt = 0;
    this.records = [];
    this.byCleanId.clear();
    this.byTeamPair.clear();
    this.queryCache.clear();
    this.clearStaleFixtures();
    this.historyQueryCache.clear();
    this.featuredTipsCache = null;
    this.featuredTipsByRangeCache.clear();
    this.featuredEvaluationCache = null;
    this.valueEdgeEvaluationCache = null;
    this.leaguesCatalogCache = null;
    this.standingsCatalogCache = null;
    this.liveQueryCache.clear();
    this.liveScoresCache = null;
  }

  private lruGet(map: Map<string, CachedSerializedResponse>, key: string): CachedSerializedResponse | undefined {
    const val = map.get(key);
    if (val === undefined) return undefined;
    map.delete(key);
    map.set(key, val);
    return val;
  }

  private getTotalResponseCacheBytes(): number {
    let total = 0;
    const maps = [this.queryCache, this.historyQueryCache, this.liveQueryCache, this.featuredTipsByRangeCache];
    for (const m of maps) {
      for (const entry of m.values()) {
        total += entry.jsonPayload.length * 2;
      }
    }
    const singletons = [
      this.featuredTipsCache,
      this.featuredEvaluationCache,
      this.valueEdgeEvaluationCache,
      this.leaguesCatalogCache,
      this.standingsCatalogCache,
    ];
    for (const s of singletons) {
      if (s) total += s.jsonPayload.length * 2;
    }
    return total;
  }

  private lruSet(map: Map<string, CachedSerializedResponse>, key: string, value: CachedSerializedResponse, maxSize: number): void {
    const entryBytes = value.jsonPayload.length * 2; // UTF-16 JS string footprint estimate
    if (entryBytes > this.MAX_SINGLE_CACHE_ENTRY_BYTES) {
      // Skip caching oversized responses to prevent sudden heap spikes on 512MB plans
      map.delete(key);
      return;
    }

    if (map.has(key)) {
      map.delete(key);
    }

    let totalBytes = entryBytes + this.getTotalResponseCacheBytes();

    while (map.size > 0 && map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = map.get(oldestKey);
      if (oldestVal) {
        totalBytes -= oldestVal.jsonPayload.length * 2;
      }
      map.delete(oldestKey);
    }

    if (totalBytes > this.RESPONSE_CACHE_MAX_BYTES) {
      const evictionOrder = [this.liveQueryCache, this.historyQueryCache, this.featuredTipsByRangeCache, this.queryCache];
      for (const targetMap of evictionOrder) {
        while (totalBytes > this.RESPONSE_CACHE_MAX_BYTES && targetMap.size > 0) {
          const oldestKey = targetMap.keys().next().value;
          if (oldestKey === undefined) break;
          const oldestVal = targetMap.get(oldestKey);
          if (oldestVal) {
            totalBytes -= oldestVal.jsonPayload.length * 2;
          }
          targetMap.delete(oldestKey);
        }
        if (totalBytes <= this.RESPONSE_CACHE_MAX_BYTES) break;
      }
      if (totalBytes > this.RESPONSE_CACHE_MAX_BYTES && this.standingsCatalogCache) {
        totalBytes -= this.standingsCatalogCache.jsonPayload.length * 2;
        this.standingsCatalogCache = null;
      }
      if (totalBytes > this.RESPONSE_CACHE_MAX_BYTES && this.leaguesCatalogCache) {
        totalBytes -= this.leaguesCatalogCache.jsonPayload.length * 2;
        this.leaguesCatalogCache = null;
      }
      if (totalBytes > this.RESPONSE_CACHE_MAX_BYTES && this.valueEdgeEvaluationCache) {
        totalBytes -= this.valueEdgeEvaluationCache.jsonPayload.length * 2;
        this.valueEdgeEvaluationCache = null;
      }
      if (totalBytes > this.RESPONSE_CACHE_MAX_BYTES && this.featuredEvaluationCache) {
        totalBytes -= this.featuredEvaluationCache.jsonPayload.length * 2;
        this.featuredEvaluationCache = null;
      }
      if (totalBytes > this.RESPONSE_CACHE_MAX_BYTES && this.featuredTipsCache) {
        totalBytes -= this.featuredTipsCache.jsonPayload.length * 2;
        this.featuredTipsCache = null;
      }
    }

    map.set(key, value);
  }

  /**
   * Invalidates only the server projections & response caches affected by the mutated DB domain.
   */
  public invalidate(domain: DbMutationDomain = 'all'): void {
    if (domain === 'measurements' || domain === 'bets' || domain === 'metadata') {
      // Non-index metadata updates should not flush warm upcoming/history/standings caches
      return;
    }

    if (domain === 'standings') {
      this.standingsCatalogCache = null;
      return;
    }

    if (domain === 'live') {
      this.liveScoresCache = null;
      this.liveQueryCache.clear();
      this.queryCache.clear();
      this.clearStaleFixtures();
      return;
    }

    if (domain === 'odds') {
      this.indexBuiltAt = 0;
      this.indexVersion++;
      this.queryCache.clear();
      this.clearStaleFixtures();
      this.featuredTipsCache = null;
      this.featuredTipsByRangeCache.clear();
      this.valueEdgeEvaluationCache = null;
      this.liveQueryCache.clear();
      return;
    }

    if (domain === 'history') {
      this.historyQueryCache.clear();
      this.featuredEvaluationCache = null;
      this.valueEdgeEvaluationCache = null;
      return;
    }

    // 'upcoming', 'predictions', 'all'
    this.indexBuiltAt = 0;
    this.indexVersion++;
    if (!isSqliteEnabled() || runtimeConstraints.isLowMemoryMode) {
      this.records = [];
      this.byCleanId.clear();
      this.byTeamPair.clear();
    }
    this.queryCache.clear();
    this.clearStaleFixtures();
    this.featuredTipsCache = null;
    this.featuredTipsByRangeCache.clear();
    this.featuredEvaluationCache = null;
    this.valueEdgeEvaluationCache = null;
    this.leaguesCatalogCache = null;
    this.liveQueryCache.clear();
    if (domain === 'all') {
      this.historyQueryCache.clear();
      this.standingsCatalogCache = null;
      this.liveScoresCache = null;
    }
  }

  public clearLiveCache(): void {
    this.liveScoresCache = null;
    this.liveScoresPromise = null;
    this.liveQueryCache.clear();
    this.queryCache.clear();
    this.clearStaleFixtures();
    this.historyQueryCache.clear();
  }

  /**
   * Flushes all league-ranking-dependent caches (catalog, filtered fixture queries, history, live, accumulators)
   * without dropping the warm upcoming fixtures index.
   */
  public invalidateLeaguePerformanceCaches(): void {
    this.leaguesCatalogCache = null;
    this.queryCache.clear();
    this.clearStaleFixtures();
    this.historyQueryCache.clear();
    this.liveQueryCache.clear();
    this.featuredTipsCache = null;
    this.featuredTipsByRangeCache.clear();
  }

  private getRankedHistoricalLeagues(): Array<TopWinningLeagueInput & TopWinningLeagueStat> {
    if (!isSqliteEnabled()) return [];
    const persisted = leaguePerformanceDb.getPersistedRankings(true);
    if (persisted.length === 0) return [];

    return persisted.map((rec) => ({
      code: rec.leagueCode,
      name: rec.leagueName,
      country: rec.country,
      won: rec.totalWon,
      lost: rec.totalLost,
      voidCount: rec.totalVoid,
      settled: rec.settledCount,
      winRate: rec.winRate,
      lossRate: rec.lossRate,
      wilsonScore: rec.wilsonScore,
      lossWilsonScore: rec.lossWilsonScore,
      isTopWinning: rec.isTopWinning,
      topWinningRank: rec.topWinningRank,
      isMostLosing: rec.isMostLosing,
      mostLosingRank: rec.mostLosingRank,
    }));
  }

  private getTopWinningLeagueRefs(): TopWinningLeagueRef[] {
    return extractTopWinningRefs(this.getRankedHistoricalLeagues());
  }

  private getMostLosingLeagueRefs(): MostLosingLeagueRef[] {
    return extractMostLosingRefs(this.getRankedHistoricalLeagues());
  }

  /**
   * Ensures the warm server-side projection index is loaded and merged once from SQLite.
   */
  public async ensureIndexReady(forceRefresh = false): Promise<void> {
    if (!isSqliteEnabled()) {
      this.records = [];
      this.byCleanId.clear();
      this.indexBuiltAt = 0;
      this.indexBuiltVersion = -1;
      this.indexBuildStartedVersion = -1;
      return;
    }

    const now = Date.now();
    if (
      !forceRefresh &&
      this.indexBuiltAt > 0 &&
      this.indexBuiltVersion === this.indexVersion &&
      now - this.indexBuiltAt < this.INDEX_TTL_MS
    ) {
      return;
    }

    // Coalesce onto active build when it already reflects the latest DB state (or non-forced read)
    if (this.indexPromise) {
      if (!forceRefresh || this.indexBuildStartedVersion === this.indexVersion) {
        return this.indexPromise;
      }
      await this.indexPromise.catch(() => {});
      // Re-check after awaiting previous build in case another request already rebuilt the latest version
      if (this.indexBuiltAt > 0 && this.indexBuiltVersion === this.indexVersion) {
        return;
      }
    }

    const buildVersion = this.indexVersion;
    this.indexBuildStartedVersion = buildVersion;
    const activePromise = (async () => {
      try {
        await db.init();
        await predictionsDb.init();

        const upcomingList = db.getUpcomingFixtures({ skipSort: true, listProjection: true });
        const predictionsList = predictionsDb.getUpcomingPredictionsForIndex();
        // perf/free-tier: yield between synchronous better-sqlite3 phases so a
        // long index rebuild does not block /api/health and other requests.
        await new Promise((resolve) => setImmediate(resolve));
        const targetOddsIds = new Set<string>();
        for (const f of upcomingList) {
          if (f.id) {
            targetOddsIds.add(f.id);
            const cId = cleanFixtureId(f.id);
            if (cId) targetOddsIds.add(cId);
          }
        }
        for (const p of predictionsList) {
          if (p.id) {
            targetOddsIds.add(p.id);
            const cId = cleanFixtureId(p.id);
            if (cId) targetOddsIds.add(cId);
          }
        }
        const oddsMap = db.getActiveMatchOddsCache(targetOddsIds);
        targetOddsIds.clear();
        // perf/free-tier: yield again before the merge loop below.
        await new Promise((resolve) => setImmediate(resolve));
        const activeSettings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;

        const getDateWindow = (dateStr?: string): string[] => {
          const dStr = normalizeDateStr(dateStr || '');
          if (!dStr) return [];
          const base = new Date(`${dStr}T12:00:00Z`);
          if (isNaN(base.getTime())) return [dStr];
          return [dStr, getUtcDateStr(-1, base), getUtcDateStr(1, base)];
        };

        const predMap = new Map<string, Fixture>();
        const predByTeamDateMap = new Map<string, Fixture>();
        const predByDateBucket = new Map<string, Fixture[]>();
        const matchedPredictions = new Set<Fixture>();

        for (const p of predictionsList) {
          if (p.id) {
            predMap.set(p.id, p);
            const cId = cleanFixtureId(p.id);
            if (cId) predMap.set(cId, p);
          }
          const pComp: CompetitionContext = { div: p.league, leagueName: p.leagueName, stage: p.stage };
          const hKey = normTeamKey(p.homeTeam, pComp);
          const aKey = normTeamKey(p.awayTeam, pComp);
          const dKey = normalizeDateStr(p.matchDate || '');
          if (hKey && aKey && dKey) {
            const k = `${dKey}__${hKey}__${aKey}`;
            if (!predByTeamDateMap.has(k)) {
              predByTeamDateMap.set(k, p);
            }
          }
          const bucketKey = dKey || '__UNDATED__';
          const bucket = predByDateBucket.get(bucketKey) || [];
          bucket.push(p);
          predByDateBucket.set(bucketKey, bucket);
        }

        const findMatchingPrediction = (f: Fixture): Fixture | undefined => {
          const cleanId = cleanFixtureId(f.id);
          const byId = predMap.get(f.id) || (cleanId ? predMap.get(cleanId) : undefined);
          if (byId) return byId;

          const fComp: CompetitionContext = { div: f.league, leagueName: f.leagueName, stage: f.stage };
          const hKey = normTeamKey(f.homeTeam, fComp);
          const aKey = normTeamKey(f.awayTeam, fComp);
          if (!hKey || !aKey) return undefined;

          const dateWindow = getDateWindow(f.matchDate);
          for (const dw of dateWindow) {
            const exact = predByTeamDateMap.get(`${dw}__${hKey}__${aKey}`);
            if (exact) return exact;
          }

          const fHCohort = resolveTeamCohort(f.homeTeam, fComp);
          const fACohort = resolveTeamCohort(f.awayTeam, fComp);

          // Fuzzy fallback across ±1 UTC day window (plus undated rows) for provider name variations
          let bestCand: { pred: Fixture; score: number } | null = null;
          const bucketKeys = dateWindow.length > 0 ? [...dateWindow, '__UNDATED__'] : ['__UNDATED__'];
          for (const bk of bucketKeys) {
            const bucket = predByDateBucket.get(bk);
            if (!bucket) continue;
            for (const cand of bucket) {
              if (matchedPredictions.has(cand)) continue;
              const cComp: CompetitionContext = { div: cand.league, leagueName: cand.leagueName, stage: cand.stage };
              if (
                resolveTeamCohort(cand.homeTeam, cComp) !== fHCohort ||
                resolveTeamCohort(cand.awayTeam, cComp) !== fACohort
              ) {
                continue;
              }
              const hScore = teamMatchScore(f.homeTeam, cand.homeTeam);
              if (hScore < 80) continue;
              const aScore = teamMatchScore(f.awayTeam, cand.awayTeam);
              if (aScore < 80) continue;
              const combined = hScore + aScore;
              if (!bestCand || combined > bestCand.score) {
                bestCand = { pred: cand, score: combined };
              }
            }
          }
          return bestCand?.pred;
        };

        const mergedMap = new Map<string, WorkerIndexedRecord>();
        const mergedByTeamDate = new Map<string, string>();

        const registerTeamDateKeys = (f: Fixture, canonicalCleanId: string) => {
          const fComp: CompetitionContext = { div: f.league, leagueName: f.leagueName, stage: f.stage };
          const hk = normTeamKey(f.homeTeam, fComp);
          const ak = normTeamKey(f.awayTeam, fComp);
          const dk = normalizeDateStr(f.matchDate || '');
          if (hk && ak && dk) {
            const tdKey = `${dk}__${hk}__${ak}`;
            if (!mergedByTeamDate.has(tdKey)) {
              mergedByTeamDate.set(tdKey, canonicalCleanId);
            }
          }
        };

        const findExistingMergedKeyByTeams = (f: Fixture): string | undefined => {
          const fComp: CompetitionContext = { div: f.league, leagueName: f.leagueName, stage: f.stage };
          const hk = normTeamKey(f.homeTeam, fComp);
          const ak = normTeamKey(f.awayTeam, fComp);
          if (!hk || !ak) return undefined;
          for (const dw of getDateWindow(f.matchDate)) {
            const existingKey = mergedByTeamDate.get(`${dw}__${hk}__${ak}`);
            if (existingKey && mergedMap.has(existingKey)) {
              return existingKey;
            }
          }
          return undefined;
        };

        if (upcomingList.length > 0) {
          let mergedCount = 0;
          for (const f of upcomingList) {
            // perf/free-tier: cooperative yield every 500 fixtures so the merge
            // loop cannot monopolise the event loop on a 1-vCPU container.
            if (++mergedCount % 500 === 0) {
              await new Promise((resolve) => setImmediate(resolve));
            }
            if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
              continue;
            }
            const cleanId = cleanFixtureId(f.id);
            const p = findMatchingPrediction(f);
            if (p) {
              matchedPredictions.add(p);
            }
            const cachedMapOdds = oddsMap.get(cleanId) || oddsMap.get(f.id) || oddsMap.get(`mb_${cleanId}`);
            const fallbackOdds =
              f.marketOdds?.provider === 'MELBET'
                ? f.marketOdds
                : p?.marketOdds?.provider === 'MELBET'
                ? p.marketOdds
                : p?.prediction?.marketOdds?.provider === 'MELBET'
                ? p.prediction.marketOdds
                : undefined;
            const resolvedOdds = cachedMapOdds?.provider === 'MELBET' ? cachedMapOdds : fallbackOdds;
            const fallbackMs = getFixtureKickoffMs({
              matchDate: f.matchDate,
              kickOffTime: f.kickOffTime,
            });
            const resolvedTimestamp =
              f.timestamp ||
              p?.timestamp ||
              (fallbackMs ? Math.floor(fallbackMs / 1000) : undefined);

            const resolvedPrediction = p?.prediction || f.prediction;
            const resolvedMarkets = p?.markets || f.markets;
            const resolvedMlo = p?.mostLikelyOutcome || f.mostLikelyOutcome;
            const resolvedHomeStats = p?.homeStats || f.homeStats;
            const resolvedAwayStats = p?.awayStats || f.awayStats;
            const resolvedMeasurements = p?.measurements || f.measurements;

            const mergedSource: Fixture = resolvedPrediction
              ? {
                  ...f,
                  timestamp: resolvedTimestamp,
                  marketOdds: resolvedOdds,
                  prediction: resolvedPrediction,
                  markets: resolvedMarkets,
                  mostLikelyOutcome: resolvedMlo,
                  homeStats: resolvedHomeStats,
                  awayStats: resolvedAwayStats,
                  measurements: resolvedMeasurements,
                }
              : {
                  ...f,
                  timestamp: resolvedTimestamp,
                  marketOdds: resolvedOdds,
                  prediction: undefined,
                };

            // Check if a duplicate fixture for the exact same match (e.g. fs_ vs mb_) is already indexed
            const duplicateKey = mergedMap.has(cleanId) ? cleanId : findExistingMergedKeyByTeams(f);
            if (duplicateKey) {
              const existingRec = mergedMap.get(duplicateKey);
              if (existingRec) {
                const existingHasPred = Boolean(existingRec.slimFixture.prediction);
                const newHasPred = Boolean(mergedSource.prediction);
                const newIsMelbet = mergedSource.providerId === 'MELBET' || String(mergedSource.id || '').startsWith('mb_');
                const existingIsMelbet = existingRec.slimFixture.providerId === 'MELBET' || String(existingRec.slimFixture.id || '').startsWith('mb_');

                const baseMeta = newIsMelbet || !existingIsMelbet ? mergedSource : existingRec.slimFixture;
                const combinedSource: Fixture = {
                  ...baseMeta,
                  marketOdds: mergedSource.marketOdds?.provider === 'MELBET' ? mergedSource.marketOdds : existingRec.marketOdds,
                  prediction: newHasPred ? mergedSource.prediction : existingHasPred ? existingRec.slimFixture.prediction : undefined,
                  markets:
                    (mergedSource.markets && mergedSource.markets.length > 0 ? mergedSource.markets : undefined) ||
                    (existingRec.fullMarkets && existingRec.fullMarkets.length > 0 ? existingRec.fullMarkets : undefined),
                  mostLikelyOutcome: mergedSource.mostLikelyOutcome || existingRec.slimFixture.mostLikelyOutcome,
                  completenessScore:
                    typeof mergedSource.completenessScore === 'number'
                      ? mergedSource.completenessScore
                      : existingRec.slimFixture.completenessScore,
                };
                const { slimFixture, computed } = buildSlimFixture(combinedSource, combinedSource.timestamp, activeSettings);
                const sComp: CompetitionContext = { div: slimFixture.league, leagueName: slimFixture.leagueName, stage: slimFixture.stage };
                const hPair = normTeamKey(slimFixture.homeTeam, sComp);
                const aPair = normTeamKey(slimFixture.awayTeam, sComp);
                const rec: WorkerIndexedRecord = {
                  slimFixture,
                  fullMarkets: computed.resolvedMarkets || combinedSource.markets,
                  marketOdds: combinedSource.marketOdds,
                  cleanId: cleanFixtureId(slimFixture.id),
                  teamPairKey: hPair && aPair ? `${hPair}__${aPair}` : undefined,
                  sortableDateTime: getFixtureSortableDateTime(slimFixture),
                  searchBlob: `${slimFixture.homeTeam || ''} ${slimFixture.awayTeam || ''} ${slimFixture.leagueName || ''}`.toLowerCase(),
                  isLiveInDb: slimFixture.status === 'LIVE',
                };
                mergedMap.set(duplicateKey, rec);
                registerTeamDateKeys(slimFixture, duplicateKey);
                continue;
              }
            }

            const { slimFixture, computed } = buildSlimFixture(mergedSource, resolvedTimestamp, activeSettings);
            const sComp: CompetitionContext = { div: slimFixture.league, leagueName: slimFixture.leagueName, stage: slimFixture.stage };
            const hPair = normTeamKey(slimFixture.homeTeam, sComp);
            const aPair = normTeamKey(slimFixture.awayTeam, sComp);
            const rec: WorkerIndexedRecord = {
              slimFixture,
              fullMarkets: computed.resolvedMarkets || p?.markets || f.markets,
              marketOdds: resolvedOdds,
              cleanId,
              teamPairKey: hPair && aPair ? `${hPair}__${aPair}` : undefined,
              sortableDateTime: getFixtureSortableDateTime(slimFixture),
              searchBlob: `${slimFixture.homeTeam || ''} ${slimFixture.awayTeam || ''} ${slimFixture.leagueName || ''}`.toLowerCase(),
              isLiveInDb: slimFixture.status === 'LIVE',
            };
            mergedMap.set(cleanId, rec);
            registerTeamDateKeys(slimFixture, cleanId);
          }

          for (const p of predictionsList) {
            if (matchedPredictions.has(p)) continue;
            if (String((p as any).match_state || '').toLowerCase() === 'completed' || p.status === 'FINISHED' || p.status === 'CANCELLED' || p.status === 'POSTPONED') continue;
            if (isSimulationLeague(p.league, p.leagueName, undefined, p.leagueUrl, p.stage, p.homeTeam, p.awayTeam)) {
              continue;
            }
            const cleanId = cleanFixtureId(p.id);
            const existingKey = mergedMap.has(cleanId) ? cleanId : findExistingMergedKeyByTeams(p);
            if (existingKey) {
              const existingRec = mergedMap.get(existingKey);
              if (existingRec && !existingRec.slimFixture.prediction && p.prediction) {
                const enrichedSource: Fixture = {
                  ...existingRec.slimFixture,
                  marketOdds: existingRec.marketOdds || p.marketOdds || p.prediction?.marketOdds,
                  prediction: p.prediction,
                  markets: p.markets || existingRec.fullMarkets,
                  mostLikelyOutcome: p.mostLikelyOutcome || p.prediction?.mostLikelyOutcome,
                  completenessScore:
                    typeof existingRec.slimFixture.completenessScore === 'number'
                      ? existingRec.slimFixture.completenessScore
                      : p.completenessScore,
                };
                const { slimFixture, computed } = buildSlimFixture(enrichedSource, enrichedSource.timestamp, activeSettings);
                const sComp: CompetitionContext = { div: slimFixture.league, leagueName: slimFixture.leagueName, stage: slimFixture.stage };
                const hPair = normTeamKey(slimFixture.homeTeam, sComp);
                const aPair = normTeamKey(slimFixture.awayTeam, sComp);
                mergedMap.set(existingKey, {
                  slimFixture,
                  fullMarkets: computed.resolvedMarkets || p.markets,
                  marketOdds: enrichedSource.marketOdds,
                  cleanId: existingRec.cleanId,
                  teamPairKey: hPair && aPair ? `${hPair}__${aPair}` : undefined,
                  sortableDateTime: getFixtureSortableDateTime(slimFixture),
                  searchBlob: `${slimFixture.homeTeam || ''} ${slimFixture.awayTeam || ''} ${slimFixture.leagueName || ''}`.toLowerCase(),
                  isLiveInDb: slimFixture.status === 'LIVE',
                });
              }
              continue;
            }

            const fallbackMs = getFixtureKickoffMs({
              matchDate: p.matchDate,
              kickOffTime: p.kickOffTime,
            });
            const pTimestamp =
              p.timestamp ||
              (fallbackMs ? Math.floor(fallbackMs / 1000) : undefined);
            const cachedMapOdds = oddsMap.get(cleanId) || oddsMap.get(p.id) || oddsMap.get(`mb_${cleanId}`);
            const fallbackOdds =
              p.marketOdds?.provider === 'MELBET'
                ? p.marketOdds
                : p.prediction?.marketOdds?.provider === 'MELBET'
                ? p.prediction.marketOdds
                : undefined;
            const resolvedOdds = cachedMapOdds?.provider === 'MELBET' ? cachedMapOdds : fallbackOdds;
            const { slimFixture, computed } = buildSlimFixture({ ...p, marketOdds: resolvedOdds }, pTimestamp, activeSettings);
            const sComp: CompetitionContext = { div: slimFixture.league, leagueName: slimFixture.leagueName, stage: slimFixture.stage };
            const hPair = normTeamKey(slimFixture.homeTeam, sComp);
            const aPair = normTeamKey(slimFixture.awayTeam, sComp);
            const rec: WorkerIndexedRecord = {
              slimFixture,
              fullMarkets: computed.resolvedMarkets || p.markets,
              marketOdds: resolvedOdds,
              cleanId,
              teamPairKey: hPair && aPair ? `${hPair}__${aPair}` : undefined,
              sortableDateTime: getFixtureSortableDateTime(slimFixture),
              searchBlob: `${slimFixture.homeTeam || ''} ${slimFixture.awayTeam || ''} ${slimFixture.leagueName || ''}`.toLowerCase(),
              isLiveInDb: slimFixture.status === 'LIVE',
            };
            mergedMap.set(cleanId, rec);
            registerTeamDateKeys(slimFixture, cleanId);
          }
        } else {
          for (const p of predictionsList) {
            if (String((p as any).match_state || '').toLowerCase() === 'completed' || p.status === 'FINISHED' || p.status === 'CANCELLED' || p.status === 'POSTPONED') continue;
            if (isSimulationLeague(p.league, p.leagueName, undefined, p.leagueUrl, p.stage, p.homeTeam, p.awayTeam)) {
              continue;
            }
            const cleanId = cleanFixtureId(p.id);
            const fallbackMs = getFixtureKickoffMs({
              matchDate: p.matchDate,
              kickOffTime: p.kickOffTime,
            });
            const pTimestamp =
              p.timestamp ||
              (fallbackMs ? Math.floor(fallbackMs / 1000) : undefined);
            const cachedMapOdds = oddsMap.get(cleanId) || oddsMap.get(p.id) || oddsMap.get(`mb_${cleanId}`);
            const fallbackOdds =
              p.marketOdds?.provider === 'MELBET'
                ? p.marketOdds
                : p.prediction?.marketOdds?.provider === 'MELBET'
                ? p.prediction.marketOdds
                : undefined;
            const resolvedOdds = cachedMapOdds?.provider === 'MELBET' ? cachedMapOdds : fallbackOdds;
            const { slimFixture, computed } = buildSlimFixture({ ...p, marketOdds: resolvedOdds }, pTimestamp, activeSettings);
            const sComp: CompetitionContext = { div: slimFixture.league, leagueName: slimFixture.leagueName, stage: slimFixture.stage };
            const hPair = normTeamKey(slimFixture.homeTeam, sComp);
            const aPair = normTeamKey(slimFixture.awayTeam, sComp);
            const rec: WorkerIndexedRecord = {
              slimFixture,
              fullMarkets: computed.resolvedMarkets || p.markets,
              marketOdds: resolvedOdds,
              cleanId,
              teamPairKey: hPair && aPair ? `${hPair}__${aPair}` : undefined,
              sortableDateTime: getFixtureSortableDateTime(slimFixture),
              searchBlob: `${slimFixture.homeTeam || ''} ${slimFixture.awayTeam || ''} ${slimFixture.leagueName || ''}`.toLowerCase(),
              isLiveInDb: slimFixture.status === 'LIVE',
            };
            mergedMap.set(cleanId, rec);
            registerTeamDateKeys(slimFixture, cleanId);
          }
        }

        const allRecords = Array.from(mergedMap.values());
        const sortedFixtures = allRecords.map((r) => r.slimFixture);
        sortFixturesByPopularityInPlace(sortedFixtures);

        const recByObj = new Map<Fixture, WorkerIndexedRecord>();
        for (const rec of allRecords) {
          recByObj.set(rec.slimFixture, rec);
        }

        this.records = sortedFixtures.map((f) => recByObj.get(f)!);
        this.byCleanId.clear();
        this.byTeamPair.clear();
        for (const rec of this.records) {
          this.byCleanId.set(rec.cleanId, rec);
          if (rec.slimFixture.id) {
            this.byCleanId.set(rec.slimFixture.id, rec);
          }
          if (rec.teamPairKey && !this.byTeamPair.has(rec.teamPairKey)) {
            this.byTeamPair.set(rec.teamPairKey, rec);
          }
        }

        this.indexBuiltAt = Date.now();
        if (this.indexVersion === buildVersion) {
          this.indexBuiltVersion = buildVersion;
        }
        this.queryCache.clear();
        this.featuredTipsCache = null;
        this.featuredTipsByRangeCache.clear();
        this.leaguesCatalogCache = null;
        this.liveQueryCache.clear();
        predMap.clear();
        predByTeamDateMap.clear();
        predByDateBucket.clear();
        matchedPredictions.clear();
        mergedByTeamDate.clear();
        mergedMap.clear();
        recByObj.clear();
        oddsMap.clear();
      } finally {
        if (this.indexPromise === activePromise) {
          this.indexPromise = null;
        }
      }
    })();

    this.indexPromise = activePromise;
    return activePromise;
  }

  private buildLiveDateWindowSet(): Set<string> {
    const now = new Date();
    return new Set([
      getUtcDateStr(-2, now),
      getUtcDateStr(-1, now),
      getUtcDateStr(0, now),
      getUtcDateStr(1, now),
      getUtcDateStr(2, now),
    ]);
  }

  private findRecordForLiveScore(
    s: Pick<LiveScore, 'fixtureId' | 'homeTeam' | 'awayTeam' | 'league' | 'leagueName'>,
    dateWindow?: Set<string>
  ): WorkerIndexedRecord | undefined {
    const cleanId = cleanFixtureId(s.fixtureId);
    const direct = this.byCleanId.get(s.fixtureId) || (cleanId ? this.byCleanId.get(cleanId) : undefined);
    if (direct) return direct;

    const sComp: CompetitionContext = { div: s.league, leagueName: s.leagueName };
    const hk = normTeamKey(s.homeTeam, sComp);
    const ak = normTeamKey(s.awayTeam, sComp);
    if (hk && ak) {
      const exactPair = this.byTeamPair.get(`${hk}__${ak}`);
      if (exactPair) return exactPair;
    }

    if (!s.homeTeam || !s.awayTeam || this.records.length === 0) return undefined;
    const sHCohort = resolveTeamCohort(s.homeTeam, sComp);
    const sACohort = resolveTeamCohort(s.awayTeam, sComp);
    const allowedDates = dateWindow || this.buildLiveDateWindowSet();
    let bestRec: WorkerIndexedRecord | undefined;
    let bestRank = -1;

    for (const rec of this.records) {
      const f = rec.slimFixture;
      const dStr = normalizeDateStr(f.matchDate || '');
      if (dStr && !allowedDates.has(dStr)) continue;

      const fComp: CompetitionContext = { div: f.league, leagueName: f.leagueName, stage: f.stage };
      if (
        resolveTeamCohort(f.homeTeam, fComp) !== sHCohort ||
        resolveTeamCohort(f.awayTeam, fComp) !== sACohort
      ) {
        continue;
      }

      const align = resolveFixtureAlignment(s.homeTeam, s.awayTeam, f.homeTeam, f.awayTeam);
      if (!align.matched || !align.isHomeFixture) continue;

      const hScore = teamMatchScore(s.homeTeam, f.homeTeam);
      if (hScore < 80) continue;
      const aScore = teamMatchScore(s.awayTeam, f.awayTeam);
      if (aScore < 80) continue;

      const predBonus = f.prediction ? 50 : 0;
      const rank = hScore + aScore + predBonus;
      if (rank > bestRank) {
        bestRank = rank;
        bestRec = rec;
      }
    }

    return bestRec;
  }

  private applyLiveUpdatesInPlace(scores: LiveScore[]): void {
    if (this.indexBuiltAt === 0 || this.records.length === 0 || !scores || scores.length === 0) {
      this.liveQueryCache.clear();
      this.queryCache.clear();
      return;
    }

    const dateWindow = this.buildLiveDateWindowSet();
    let anyStateTransition = false;

    for (const s of scores) {
      const rec = this.findRecordForLiveScore(s, dateWindow);
      if (!rec) continue;

      const nextStatus: Fixture['status'] = s.status === 'FINISHED' ? 'FINISHED' : 'LIVE';
      const nextKickOffTime = s.status === 'FINISHED' ? 'FT' : s.minute ? `${s.minute}'` : 'Live';
      const nextIsLiveInDb = nextStatus === 'LIVE';
      if (rec.slimFixture.status !== nextStatus || rec.isLiveInDb !== nextIsLiveInDb) {
        anyStateTransition = true;
      }

      rec.slimFixture = {
        ...rec.slimFixture,
        status: nextStatus,
        minute: s.minute,
        kickOffTime: nextKickOffTime,
        score: { home: s.homeScore, away: s.awayScore },
      };
      rec.isLiveInDb = nextIsLiveInDb;
    }

    this.liveQueryCache.clear();
    this.queryCache.clear();
    if (anyStateTransition) {
      this.featuredTipsCache = null;
      this.featuredTipsByRangeCache.clear();
    }
  }

  /**
   * Sequentially pre-warms the server fixture index, leagues catalog, and featured tips cache on boot
   * so the first client request hits warm memory immediately.
   */
  public async prewarmCachesOnBoot(): Promise<void> {
    if (!isSqliteEnabled()) return;
    if (this.prewarmPromise) return this.prewarmPromise;

    this.prewarmPromise = (async () => {
      try {
        await this.ensureIndexReady(false);
        await this.getSortedLeaguesCatalog();
        await this.getFeaturedHighConfidenceTips(false);
      } catch (err: any) {
        console.warn('[FixturesWorker] Boot pre-warm notice:', err?.message);
      } finally {
        this.prewarmPromise = null;
      }
    })();

    return this.prewarmPromise;
  }

  /**
   * perf/free-tier: small boot pre-warm for today's fixtures only (the default
   * first-load view). Builds the fixture index and runs one TODAY query, so the
   * first request after a Railway sleep/wake does not pay the full rebuild.
   * Deliberately skips the leagues catalog and featured-tips build that the
   * full prewarm does — those load lazily on demand. Time-boxed by the caller
   * (server.ts races it against 8s); the work is bounded to one query.
   */
  public async prewarmTodayCachesOnBoot(): Promise<void> {
    if (!isSqliteEnabled()) return;
    if (this.prewarmPromise) return this.prewarmPromise;

    this.prewarmPromise = (async () => {
      try {
        const startedAt = Date.now();
        await this.ensureIndexReady(false);
        await this.queryUpcomingFixtures({ dateFilter: 'TODAY', serveStale: false });
        console.log(`[Perf] boot pre-warm (today only): ${Date.now() - startedAt}ms`);
      } catch (err: any) {
        console.warn('[FixturesWorker] Boot pre-warm notice:', err?.message);
      } finally {
        this.prewarmPromise = null;
      }
    })();

    return this.prewarmPromise;
  }

  /**
   * Cached, deduplicated Live Scores fetcher shared across routers.
   */
  public async getCachedLiveScores(forceRefresh = false): Promise<{
    scores: LiveScore[];
    liveIdSet: Set<string>;
    signature: string;
  }> {
    if (!isScrapingEnabled()) {
      this.liveScoresCache = null;
      return {
        scores: [],
        liveIdSet: new Set<string>(),
        signature: 'SCRAPING_OFF',
      };
    }

    const now = Date.now();
    if (!forceRefresh && this.liveScoresCache && now - this.liveScoresCache.fetchedAt < this.LIVE_SCORES_TTL_MS) {
      const liveIdSet = new Set<string>();
      for (const s of this.liveScoresCache.scores) {
        if (s.fixtureId) {
          const clean = cleanFixtureId(s.fixtureId);
          liveIdSet.add(s.fixtureId);
          if (clean) {
            liveIdSet.add(clean);
            liveIdSet.add(`fs_${clean}`);
            liveIdSet.add(`mb_${clean}`);
          }
        }
      }
      return {
        scores: this.liveScoresCache.scores,
        liveIdSet,
        signature: this.liveScoresCache.signature,
      };
    }

    if (!this.liveScoresPromise || forceRefresh) {
      // perf/free-tier: timing log for the Flashscore live feed fetch.
      const liveFetchStartedAt = Date.now();
      this.liveScoresPromise = flashscoreScraperService
        .getLiveScores()
        .then((scores) => {
          console.log(`[Perf] flashscore live feed: ${scores.length} live scores in ${Date.now() - liveFetchStartedAt}ms`);
          return scores;
        })
        .catch(() => [] as LiveScore[])
        .finally(() => {
          this.liveScoresPromise = null;
        });
    }

    const prevSignature = this.liveScoresCache?.signature;
    const scores = await this.liveScoresPromise;
    const signature = scores
      .map((s) => `${s.fixtureId}:${s.homeScore}-${s.awayScore}:${s.minute}:${s.status}`)
      .join('|');

    if (isSqliteEnabled() && scores && scores.length > 0 && signature !== prevSignature) {
      try {
        const updates = scores.map((s) => ({
          id: s.fixtureId,
          homeTeam: s.homeTeam,
          awayTeam: s.awayTeam,
          status: s.status === 'FINISHED' ? 'FINISHED' : 'LIVE',
          kickOffTime: s.status === 'FINISHED' ? 'FT' : s.minute ? `${s.minute}'` : 'Live',
          score: { home: s.homeScore, away: s.awayScore },
        }));
        db.updateUpcomingFixtureStatuses(updates, { skipNotify: true });
        this.applyLiveUpdatesInPlace(scores);
        db.evaluateBets(scores);
      } catch (syncErr: any) {
        console.warn('[FixturesWorker] Notice syncing live status to SQLite:', syncErr?.message);
      }
    }

    this.liveScoresCache = {
      scores,
      fetchedAt: Date.now(),
      signature,
    };

    const liveIdSet = new Set<string>();
    for (const s of scores) {
      if (s.fixtureId) {
        const clean = cleanFixtureId(s.fixtureId);
        liveIdSet.add(s.fixtureId);
        if (clean) {
          liveIdSet.add(clean);
          liveIdSet.add(`fs_${clean}`);
          liveIdSet.add(`mb_${clean}`);
        }
      }
    }

    return { scores, liveIdSet, signature };
  }

  /**
   * Executes filtered, sorted, pre-grouped server-side query over the warm index.
   * Resolves dateFilter='AUTO' on server so the client never downloads all dates just to pick Today/Tomorrow.
   */
  /**
   * perf/free-tier (stale-while-revalidate): a stable key for the last-good
   * fixtures payload, derived only from the request params. Returns null when
   * the result depends on server-side state that is not in the params (e.g.
   * FAVORITES with no explicit list, TOP_WINNING / EXCLUDE_LOSING rankings),
   * in which case stale serving is skipped and the query builds fresh.
   */
  private buildStaleFixturesKey(params: WorkerQueryParams): string | null {
    const league = (params.league || 'ALL').toUpperCase();
    if (
      (league === 'FAVORITES' && !(params.favoriteLeagues && params.favoriteLeagues.length > 0)) ||
      league === 'TOP_WINNING' ||
      league === 'EXCLUDE_LOSING'
    ) {
      return null;
    }
    return JSON.stringify({
      league,
      favs: params.favoriteLeagues || undefined,
      dateFilter: params.dateFilter || 'TODAY',
      date: params.date || undefined,
      startDate: params.startDate || undefined,
      endDate: params.endDate || undefined,
      search: (params.search || '').trim().toLowerCase() || undefined,
      sortBy: (params.sortBy || 'DEFAULT').toUpperCase(),
      marketFilter: (params.marketFilter || 'MOST_LIKELY').toUpperCase(),
      popularMarkets: params.popularMarkets || undefined,
      page: params.page || undefined,
      pageSize: params.pageSize || undefined,
    });
  }

  private storeStaleFixtures(key: string, value: CachedSerializedResponse): void {
    if (this.staleQueryCache.has(key)) this.staleQueryCache.delete(key);
    this.staleQueryCache.set(key, value);
    while (this.staleQueryCache.size > this.STALE_MAX_ENTRIES) {
      const oldestKey = this.staleQueryCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.staleQueryCache.delete(oldestKey);
    }
  }

  private refreshStaleFixturesInBackground(params: WorkerQueryParams, staleKey: string): void {
    if (this.staleRefreshInFlight.has(staleKey)) return;
    const refresh = this.queryUpcomingFixtures({ ...params, serveStale: false }).catch((err: any) => {
      console.warn('[Perf] fixtures background refresh notice:', err?.message || err);
    });
    this.staleRefreshInFlight.set(staleKey, refresh);
    void refresh.finally(() => {
      if (this.staleRefreshInFlight.get(staleKey) === refresh) {
        this.staleRefreshInFlight.delete(staleKey);
      }
    });
  }

  /**
   * Phase 2 (§4.2.1): cheap fixtures signature — no payload build, no index
   * rebuild, no scrape. Returns the ETag of the last good payload for this
   * exact query when one exists and is <10 min old; otherwise signature is
   * null, meaning "changed / unknown — fetch the full payload". The client
   * compares it with the ETag of its cached payload: equal => no fetch at
   * all on a tab switch. Advisory only: the client's staleMs window still
   * bounds how long a signature may be trusted.
   */
  public getFixturesSignature(params: WorkerQueryParams = {}): {
    signature: string | null;
    count: number;
    resolvedDateFilter: string;
    serverTimestamp: number;
  } {
    const staleKey = this.buildStaleFixturesKey(params);
    if (staleKey) {
      const stale = this.staleQueryCache.get(staleKey);
      if (stale && Date.now() - stale.timestamp < this.STALE_MAX_AGE_MS) {
        return {
          signature: stale.etag,
          count: stale.count ?? 0,
          resolvedDateFilter: stale.resolvedDateFilter || params.dateFilter || 'TODAY',
          serverTimestamp: Date.now(),
        };
      }
    }
    return {
      signature: null,
      count: 0,
      resolvedDateFilter: params.dateFilter || 'TODAY',
      serverTimestamp: Date.now(),
    };
  }

  /**
   * Phase 3 (§4.2.3): fixtures delta — only rows whose `updated_at` is
   * newer than `since`, filtered by the same league/date/search parameters
   * as `queryUpcomingFixtures`. Rows that left the upcoming set (finished,
   * cancelled, postponed, or deleted) come back as `removedIds`. A delta
   * whose `since` predates a full wipe, or that would carry more than
   * DELTA_MAX_ROWS changes, answers `fullRefreshRecommended` and the
   * client falls back to a full fetch. The returned fixtures are the
   * list-projection shape (same mapper as the index build); the client
   * patches them into its cached list in place by fixture id.
   */
  public queryFixturesDelta(
    params: WorkerQueryParams & { since: number }
  ): FixturesDeltaResponse {
    const serverTimestamp = Date.now();
    const sinceIso = deltaSinceToIso(params.since);
    const totalCount = (() => {
      try {
        return db.getUpcomingFixturesCount();
      } catch {
        return 0;
      }
    })();

    // Tombstones (row-by-row deletes) + the full-wipe sentinel, if any.
    let tombstonedIds: string[] = [];
    let wipedSince = false;
    try {
      const rows = sqliteDb
        .prepare('SELECT id, deleted_at FROM fixture_deletions WHERE deleted_at > ?')
        .all(params.since) as Array<{ id: string; deleted_at: number }>;
      for (const r of rows) {
        if (r.id === FIXTURE_DELETIONS_WIPE_SENTINEL) wipedSince = true;
        else tombstonedIds.push(String(r.id));
      }
      // Prune tombstones older than the delta window so the table stays small.
      try {
        sqliteDb
          .prepare('DELETE FROM fixture_deletions WHERE deleted_at < ?')
          .run(serverTimestamp - 24 * 60 * 60 * 1000);
      } catch {}
    } catch {
      tombstonedIds = [];
      wipedSince = false;
    }

    if (!isSqliteEnabled()) {
      return {
        success: true,
        changed: [],
        removedIds: [],
        serverTimestamp,
        fullRefreshRecommended: false,
        totalCount: 0,
      };
    }

    const league = params.league || 'ALL';
    const upperLeague = league.toUpperCase();
    const isFavoritesFilter = upperLeague === 'FAVORITES';
    const isTopWinningFilter = upperLeague === 'TOP_WINNING';
    const isExcludeLosingFilter = upperLeague === 'EXCLUDE_LOSING';
    const resolvedFavoriteLeagues = isFavoritesFilter
      ? (params.favoriteLeagues && params.favoriteLeagues.length > 0
          ? params.favoriteLeagues
          : db.getSettings()?.favoriteLeagues || [])
      : [];
    const resolvedTopWinningLeagues = isTopWinningFilter ? this.getTopWinningLeagueRefs() : [];
    const resolvedMostLosingLeagues = isExcludeLosingFilter ? this.getMostLosingLeagueRefs() : [];

    const rawDateFilter = (params.dateFilter || 'TODAY').trim();
    const effectiveRawFilter =
      rawDateFilter.toUpperCase() === 'AUTO' || rawDateFilter === '' ? 'TODAY' : rawDateFilter;
    const resolvedDateObj = resolveDateFilter(effectiveRawFilter);
    const activeSingleDateObj = params.date ? resolveDateFilter(params.date) : null;
    const search = (params.search || '').trim().toLowerCase();
    const startDate = params.startDate;
    const endDate = params.endDate;

    // Changed rows first (DB-side updated_at filter, terminal rows
    // included so they can be classified into removedIds), then the
    // query's league/date/search filters applied with the same helpers
    // queryUpcomingFixtures uses.
    const rows = db.getUpcomingFixtures({
      skipSort: true,
      listProjection: true,
      updatedSince: sinceIso,
      includeTerminal: true,
      limit: DELTA_MAX_ROWS + 1,
    });
    const marketFilter = (params.marketFilter || 'MOST_LIKELY').toUpperCase();
    const popularMarkets =
      marketFilter === 'POPULAR' && Array.isArray(params.popularMarkets)
        ? params.popularMarkets.slice(0, 3)
        : undefined;
    const activeSettings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const filtered = rows.filter((f) => {
      if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
        return false;
      }
      if (isFavoritesFilter) {
        if (!matchesAnyFavoriteLeague(f.league, f.leagueName, resolvedFavoriteLeagues)) return false;
      } else if (isTopWinningFilter) {
        if (!matchesTopWinningLeagueRefs(f.league, f.leagueName, resolvedTopWinningLeagues)) return false;
      } else if (isExcludeLosingFilter) {
        if (matchesMostLosingLeagueRefs(f.league, f.leagueName, resolvedMostLosingLeagues)) return false;
      } else if (league !== 'ALL' && !matchesLeague(f.league, f.leagueName, league)) {
        return false;
      }
      if (search) {
        const blob = `${f.homeTeam || ''} ${f.awayTeam || ''} ${f.leagueName || ''}`.toLowerCase();
        if (!blob.includes(search)) return false;
      }
      if (activeSingleDateObj) {
        if (!matchesResolvedDateFilter(f, activeSingleDateObj)) return false;
      } else if (startDate && endDate) {
        const fixtureDate = getFixtureUtcDate(f) || f.matchDate;
        if (fixtureDate < startDate || fixtureDate > endDate) return false;
      } else if (effectiveRawFilter !== 'ALL') {
        if (!matchesResolvedDateFilter(f, resolvedDateObj)) return false;
      }
      return true;
    });

    // Shape changed rows exactly like the full query does (slim fixture +
    // resolved market pick), so a delta patch is a drop-in replacement for
    // the cached entry. Rows the market filter excludes are dropped, as in
    // the full query.
    const slimmed: Fixture[] = [];
    for (const f of filtered) {
      const activeMarketPick = resolveMarketPickForMarkets(
        (f as any).markets,
        marketFilter,
        popularMarkets,
        (f as any).marketOdds
      );
      if (activeMarketPick === null) continue;
      const { slimFixture } = buildSlimFixture(f, f.timestamp, activeSettings);
      slimmed.push(activeMarketPick ? { ...slimFixture, activeMarketPick } : slimFixture);
    }

    return classifyFixtureDelta(slimmed, tombstonedIds, serverTimestamp, totalCount, {
      wipedSince,
      maxRows: DELTA_MAX_ROWS,
    });
  }

  public async queryUpcomingFixtures(
    params: WorkerQueryParams = {}
  ): Promise<{ jsonPayload: string; etag: string; resolvedDateFilter: string; count: number }> {
    if (!isSqliteEnabled()) {
      const payloadObj = {
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        provider: 'MELBET',
        count: 0,
        totalDatabaseCount: 0,
        resolvedDateFilter: params.dateFilter && params.dateFilter.toUpperCase() !== 'AUTO' ? params.dateFilter : 'TODAY',
        fixtures: [],
        groups: [],
      };
      const jsonPayload = JSON.stringify(payloadObj);
      return {
        jsonPayload,
        etag: makeEtag(jsonPayload),
        resolvedDateFilter: params.dateFilter && params.dateFilter.toUpperCase() !== 'AUTO' ? params.dateFilter : 'TODAY',
        count: 0,
      };
    }

    // perf/free-tier (stale-while-revalidate): if a recent good payload exists
    // for this exact query, answer immediately and rebuild in the background.
    // The caller keeps its ETag/304 behaviour; the payload is at most 10
    // minutes old (STALE_MAX_AGE_MS), matching the existing
    // stale-while-revalidate=60 header's intent at a coarser grain. forceRefresh
    // and background refreshes (serveStale: false) always build fresh.
    const queryStartedAt = Date.now();
    const staleKey =
      !params.forceRefresh && params.serveStale !== false ? this.buildStaleFixturesKey(params) : null;
    if (staleKey) {
      const stale = this.staleQueryCache.get(staleKey);
      if (stale && Date.now() - stale.timestamp < this.STALE_MAX_AGE_MS) {
        this.refreshStaleFixturesInBackground(params, staleKey);
        return {
          jsonPayload: stale.jsonPayload,
          etag: stale.etag,
          resolvedDateFilter: stale.resolvedDateFilter || params.dateFilter || 'TODAY',
          count: stale.count ?? 0,
        };
      }
    }

    if (params.forceRefresh) {
      this.queryCache.clear();
      const builtVeryRecently =
        this.indexBuiltAt > 0 &&
        this.indexBuiltVersion === this.indexVersion &&
        Date.now() - this.indexBuiltAt < 4000;
      const buildingLatestAlready =
        Boolean(this.indexPromise) && this.indexBuildStartedVersion === this.indexVersion;
      if (!builtVeryRecently && !buildingLatestAlready) {
        this.invalidate();
      }
    }

    await this.ensureIndexReady(Boolean(params.forceRefresh));
    const liveData = await this.getCachedLiveScores(false);

    const league = params.league || 'ALL';
    const upperLeague = league.toUpperCase();
    const isFavoritesFilter = upperLeague === 'FAVORITES';
    const isTopWinningFilter = upperLeague === 'TOP_WINNING';
    const isExcludeLosingFilter = upperLeague === 'EXCLUDE_LOSING';
    const resolvedFavoriteLeagues = isFavoritesFilter
      ? (params.favoriteLeagues && params.favoriteLeagues.length > 0
          ? params.favoriteLeagues
          : db.getSettings()?.favoriteLeagues || [])
      : [];
    const resolvedTopWinningLeagues = isTopWinningFilter
      ? this.getTopWinningLeagueRefs()
      : [];
    const resolvedMostLosingLeagues = isExcludeLosingFilter
      ? this.getMostLosingLeagueRefs()
      : [];
    const rawDateFilter = (params.dateFilter || 'TODAY').trim();
    const dateParam = params.date;
    const startDate = params.startDate;
    const endDate = params.endDate;
    const search = (params.search || '').trim().toLowerCase();
    const sortBy = (params.sortBy || 'DEFAULT').toUpperCase();
    const marketFilter = (params.marketFilter || 'MOST_LIKELY').toUpperCase();
    const popularMarkets =
      marketFilter === 'POPULAR' && Array.isArray(params.popularMarkets)
        ? params.popularMarkets.slice(0, 3)
        : undefined;

    const rawPage = params.page !== undefined ? Math.floor(Number(params.page)) : undefined;
    const rawPageSize = params.pageSize !== undefined ? Math.floor(Number(params.pageSize)) : undefined;
    const usePagination = Boolean(
      rawPage !== undefined && Number.isFinite(rawPage) && rawPage >= 1 &&
      rawPageSize !== undefined && Number.isFinite(rawPageSize) && rawPageSize >= 1
    );
    const reqPage = usePagination ? rawPage! : undefined;
    const reqPageSize = usePagination ? Math.min(250, Math.max(1, rawPageSize!)) : undefined;
    const timeBucket = Math.floor(Date.now() / 60_000);
    const cacheKey = JSON.stringify({
      v: this.indexVersion,
      tb: timeBucket,
      liveSig: liveData.signature,
      league,
      favs: isFavoritesFilter ? resolvedFavoriteLeagues : undefined,
      topWin: isTopWinningFilter ? resolvedTopWinningLeagues.map((t) => `${t.code}:${t.won}-${t.lost}`) : undefined,
      exclLoss: isExcludeLosingFilter ? resolvedMostLosingLeagues.map((t) => `${t.code}:${t.won}-${t.lost}`) : undefined,
      rawDateFilter,
      dateParam,
      startDate,
      endDate,
      search,
      sortBy,
      marketFilter,
      popularMarkets,
      page: reqPage,
      pageSize: reqPageSize,
    });

    const cached = this.lruGet(this.queryCache, cacheKey);
    if (cached && !params.forceRefresh) {
      return {
        jsonPayload: cached.jsonPayload,
        etag: cached.etag,
        resolvedDateFilter: cached.resolvedDateFilter || rawDateFilter,
        count: cached.count ?? 0,
      };
    }

    const livePairSet = new Set<string>();
    for (const ls of liveData.scores) {
      const lsComp: CompetitionContext = { div: ls.league, leagueName: ls.leagueName };
      const h = normTeamKey(ls.homeTeam, lsComp);
      const a = normTeamKey(ls.awayTeam, lsComp);
      if (h && a) {
        livePairSet.add(`${h}__${a}`);
      }
    }

    // Filter out already started, live, postponed, cancelled, and finished matches
    const nonLiveRecords = this.records.filter((r) => {
      const f = r.slimFixture;
      if (r.isLiveInDb) return false;
      if (liveData.liveIdSet.has(r.cleanId) || liveData.liveIdSet.has(f.id)) return false;
      if (r.teamPairKey && livePairSet.has(r.teamPairKey)) return false;
      if (isMatchStarted(f)) return false;
      return true;
    });

    const checkLeague = league !== 'ALL';
    const hasSearch = search.length > 0;
    const hasDateRange = Boolean(startDate && endDate);

    const candidateMatchesQueryFilters = (f: Fixture, searchBlob: string): boolean => {
      if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
        return false;
      }
      if (isFavoritesFilter) {
        if (!matchesAnyFavoriteLeague(f.league, f.leagueName, resolvedFavoriteLeagues)) return false;
      } else if (isTopWinningFilter) {
        if (!matchesTopWinningLeagueRefs(f.league, f.leagueName, resolvedTopWinningLeagues)) return false;
      } else if (isExcludeLosingFilter) {
        if (matchesMostLosingLeagueRefs(f.league, f.leagueName, resolvedMostLosingLeagues)) return false;
      } else if (checkLeague && !matchesLeague(f.league, f.leagueName, league)) {
        return false;
      }
      if (hasSearch && !searchBlob.includes(search)) {
        return false;
      }
      return true;
    };

    // Default upcoming fixture list strictly to TODAY, and auto-advance stale past single-date filters
    let effectiveRawFilter =
      rawDateFilter.toUpperCase() === 'AUTO' || rawDateFilter === '' ? 'TODAY' : rawDateFilter;
    let resolvedDateObj = resolveDateFilter(effectiveRawFilter);
    const todayUtcStr = getUtcDateStr(0);
    if (
      !dateParam &&
      !startDate &&
      !endDate &&
      resolvedDateObj.kind === 'SINGLE' &&
      resolvedDateObj.targetDate < todayUtcStr
    ) {
      effectiveRawFilter = 'TODAY';
      resolvedDateObj = resolveDateFilter('TODAY');
    }
    let resolvedDateFilter = effectiveRawFilter;
    if (!dateParam && !startDate && !endDate) {
      resolvedDateFilter = resolvedDateObj.canonicalKey;
    }

    const activeSingleDateObj = dateParam ? resolveDateFilter(dateParam) : null;

    const filtered: Fixture[] = [];
    for (const r of nonLiveRecords) {
      const f = r.slimFixture;

      if (!candidateMatchesQueryFilters(f, r.searchBlob)) {
        continue;
      }

      if (activeSingleDateObj) {
        if (!matchesResolvedDateFilter(f, activeSingleDateObj)) continue;
      } else if (hasDateRange) {
        const fixtureDate = getFixtureUtcDate(f) || f.matchDate;
        if (fixtureDate < startDate! || fixtureDate > endDate!) continue;
      } else if (resolvedDateFilter !== 'ALL') {
        if (!matchesResolvedDateFilter(f, resolvedDateObj)) continue;
      }

      const activeMarketPick = resolveMarketPickForMarkets(r.fullMarkets, marketFilter, popularMarkets, r.marketOdds);
      if (activeMarketPick === null) {
        continue;
      }

      filtered.push(activeMarketPick ? { ...f, activeMarketPick } : f);
    }

    let sorted =
      sortBy === 'DEFAULT'
        ? filtered // already sorted by popularity + datetime descending in index!
        : sortFixturesForQuery(filtered, sortBy, marketFilter);

    // Only auto-widen to ALL when the caller explicitly requested AUTO with no narrowing filters.
    // Explicit TODAY requests must strictly reflect today's schedule so UI labels never mismatch results.
    const isUnfilteredAutoDate =
      rawDateFilter.toUpperCase() === 'AUTO' &&
      !checkLeague &&
      !hasSearch &&
      marketFilter === 'MOST_LIKELY' &&
      !dateParam &&
      !startDate &&
      !endDate;
    if (sorted.length === 0 && isUnfilteredAutoDate && nonLiveRecords.length > 0) {
      const fallbackFiltered: Fixture[] = [];
      for (const r of nonLiveRecords) {
        const f = r.slimFixture;
        if (!candidateMatchesQueryFilters(f, r.searchBlob)) continue;
        const activeMarketPick = resolveMarketPickForMarkets(r.fullMarkets, marketFilter, popularMarkets, r.marketOdds);
        if (activeMarketPick === null) continue;
        fallbackFiltered.push(activeMarketPick ? { ...f, activeMarketPick } : f);
      }
      if (fallbackFiltered.length > 0) {
        sorted = sortBy === 'DEFAULT' ? fallbackFiltered : sortFixturesForQuery(fallbackFiltered, sortBy, marketFilter);
        resolvedDateFilter = 'ALL';
      }
    }

    const totalCount = sorted.length;
    const pagedFixtures =
      usePagination && reqPage && reqPageSize
        ? sorted.slice((reqPage - 1) * reqPageSize, reqPage * reqPageSize)
        : sorted;
    const groups = buildGroupsForFixtures(pagedFixtures);
    const totalPages = usePagination && reqPageSize ? Math.max(1, Math.ceil(totalCount / reqPageSize)) : 1;

    const payloadObj: Record<string, any> = {
      success: true,
      provider: 'MELBET',
      count: totalCount,
      totalDatabaseCount: nonLiveRecords.length,
      resolvedDateFilter,
      fixtures: pagedFixtures,
      groups,
    };
    if (usePagination && reqPage && reqPageSize) {
      payloadObj.totalCount = totalCount;
      payloadObj.page = reqPage;
      payloadObj.pageSize = reqPageSize;
      payloadObj.totalPages = totalPages;
      payloadObj.hasMore = reqPage < totalPages;
    }

    const jsonPayload = JSON.stringify(payloadObj);
    const etag = makeEtag(jsonPayload);

    const freshResult: CachedSerializedResponse = {
      jsonPayload,
      etag,
      timestamp: Date.now(),
      resolvedDateFilter,
      count: totalCount,
    };
    this.lruSet(this.queryCache, cacheKey, freshResult, this.QUERY_CACHE_MAX);
    // perf/free-tier: keep the last good payload for stale-while-revalidate.
    const storeStaleKey = this.buildStaleFixturesKey(params);
    if (storeStaleKey) this.storeStaleFixtures(storeStaleKey, freshResult);
    console.log(
      `[Perf] fixtures query: ${totalCount} fixtures in ${Date.now() - queryStartedAt}ms (league=${league}, dateFilter=${resolvedDateFilter})`
    );

    return {
      jsonPayload,
      etag,
      resolvedDateFilter,
      count: totalCount,
    };
  }

  /**
   * Pre-enriches, filters, sorts, and groups LIVE fixtures using O(1) warm-index lookups (zero N+1 SQLite queries).
   */
  public async queryLiveFixtures(params?: {
    league?: string;
    favoriteLeagues?: Array<string | FavoriteLeagueEntry>;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
    limit?: number;
  }): Promise<{ jsonPayload: string; etag: string }> {
    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        provider: 'FLASHSCORE',
        count: 0,
        fixtures: [],
        groups: [],
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }

    await this.ensureIndexReady(false);
    const liveData = await this.getCachedLiveScores(false);

    const league = params?.league || 'ALL';
    const upperLeague = league.toUpperCase();
    const isFavoritesFilter = upperLeague === 'FAVORITES';
    const isTopWinningFilter = upperLeague === 'TOP_WINNING';
    const isExcludeLosingFilter = upperLeague === 'EXCLUDE_LOSING';
    const resolvedFavoriteLeagues = isFavoritesFilter
      ? (params?.favoriteLeagues && params.favoriteLeagues.length > 0
          ? params.favoriteLeagues
          : db.getSettings()?.favoriteLeagues || [])
      : [];
    const resolvedTopWinningLeagues = isTopWinningFilter
      ? this.getTopWinningLeagueRefs()
      : [];
    const resolvedMostLosingLeagues = isExcludeLosingFilter
      ? this.getMostLosingLeagueRefs()
      : [];
    const search = (params?.search || '').trim().toLowerCase();
    const sortBy = (params?.sortBy || 'DEFAULT').toUpperCase();
    const marketFilter = (params?.marketFilter || 'MOST_LIKELY').toUpperCase();
    const popularMarkets =
      marketFilter === 'POPULAR' && Array.isArray(params?.popularMarkets)
        ? params.popularMarkets.slice(0, 3)
        : undefined;
    const limit = params?.limit && params.limit > 0 ? params.limit : 200;

    const cacheKey = JSON.stringify({
      v: this.indexVersion,
      liveSig: liveData.signature,
      league,
      favs: isFavoritesFilter ? resolvedFavoriteLeagues : undefined,
      topWin: isTopWinningFilter ? resolvedTopWinningLeagues.map((t) => `${t.code}:${t.won}-${t.lost}`) : undefined,
      exclLoss: isExcludeLosingFilter ? resolvedMostLosingLeagues.map((t) => `${t.code}:${t.won}-${t.lost}`) : undefined,
      search,
      sortBy,
      marketFilter,
      popularMarkets,
      limit,
    });

    const cached = this.lruGet(this.liveQueryCache, cacheKey);
    if (cached && Date.now() - cached.timestamp < this.LIVE_SCORES_TTL_MS) {
      return { jsonPayload: cached.jsonPayload, etag: cached.etag };
    }

    let rawLive: Fixture[] = [];
    const matchedMetaById = new Map<string, { fullMarkets?: MarketOption[]; marketOdds?: ScrapedMarketOdds }>();

    if (liveData.scores.length > 0) {
      const todayResolved = resolveDateFilter('TODAY');
      const todayTargetDate = todayResolved.kind === 'SINGLE' ? todayResolved.targetDate : getUtcDateStr(0);
      const dateWindow = this.buildLiveDateWindowSet();

      const indexRecByScore = new Map<LiveScore, WorkerIndexedRecord>();
      const missingPredInputs: Array<{ fixtureId: string; homeTeam: string; awayTeam: string; matchDate?: string }> = [];

      for (const s of liveData.scores) {
        const rec = this.findRecordForLiveScore(s, dateWindow);
        if (rec) {
          indexRecByScore.set(s, rec);
        }
        if (!rec || !rec.slimFixture.prediction) {
          missingPredInputs.push({
            fixtureId: s.fixtureId,
            homeTeam: s.homeTeam,
            awayTeam: s.awayTeam,
            matchDate: todayTargetDate,
          });
        }
      }

      const dbPredMap =
        missingPredInputs.length > 0
          ? predictionsDb.findPredictionsForLiveMatches(missingPredInputs)
          : new Map<string, Fixture>();

      rawLive = liveData.scores.map((s) => {
        const cleanId = cleanFixtureId(s.fixtureId);
        const existing = indexRecByScore.get(s);
        const dbPred = dbPredMap.get(s.fixtureId) || (cleanId ? dbPredMap.get(cleanId) : undefined);
        const liveKickOffTime = s.status === 'FINISHED' ? 'FT' : s.minute ? `${s.minute}'` : 'Live';
        const liveStatus: Fixture['status'] = 'LIVE';

        if (existing && existing.slimFixture.prediction) {
          const liveFixture: Fixture = {
            ...existing.slimFixture,
            status: liveStatus,
            minute: s.minute,
            score: { home: s.homeScore, away: s.awayScore },
            kickOffTime: liveKickOffTime,
          };
          matchedMetaById.set(liveFixture.id, {
            fullMarkets: existing.fullMarkets,
            marketOdds: existing.marketOdds || liveFixture.marketOdds,
          });
          return liveFixture;
        }

        if (dbPred && (dbPred.prediction || (dbPred.markets && dbPred.markets.length > 0))) {
          const baseId =
            existing?.slimFixture.id ||
            (s.fixtureId.startsWith('fs_') || s.fixtureId.startsWith('mb_') ? s.fixtureId : `fs_${s.fixtureId}`);
          const resolvedOdds =
            dbPred.marketOdds?.provider === 'MELBET'
              ? dbPred.marketOdds
              : existing?.marketOdds?.provider === 'MELBET'
              ? existing.marketOdds
              : dbPred.prediction?.marketOdds?.provider === 'MELBET'
              ? dbPred.prediction.marketOdds
              : undefined;
          const mergedSource: Fixture = {
            ...(existing?.slimFixture || {}),
            ...dbPred,
            id: baseId,
            providerId: existing?.slimFixture.providerId || dbPred.providerId || 'FLASHSCORE',
            league: existing?.slimFixture.league || dbPred.league || s.league || 'ALL',
            leagueName: existing?.slimFixture.leagueName || dbPred.leagueName || s.leagueName || 'Live In-Play',
            matchDate: existing?.slimFixture.matchDate || dbPred.matchDate || todayTargetDate,
            kickOffTime: liveKickOffTime,
            homeTeam: existing?.slimFixture.homeTeam || s.homeTeam || dbPred.homeTeam,
            awayTeam: existing?.slimFixture.awayTeam || s.awayTeam || dbPred.awayTeam,
            homeBadge: existing?.slimFixture.homeBadge || dbPred.homeBadge,
            awayBadge: existing?.slimFixture.awayBadge || dbPred.awayBadge,
            status: liveStatus,
            minute: s.minute,
            score: { home: s.homeScore, away: s.awayScore },
            marketOdds: resolvedOdds,
          };
          const { slimFixture, computed } = buildSlimFixture(mergedSource, mergedSource.timestamp);
          matchedMetaById.set(slimFixture.id, {
            fullMarkets: computed.resolvedMarkets || dbPred.markets,
            marketOdds: resolvedOdds,
          });
          return slimFixture;
        }

        if (existing) {
          const liveFixture: Fixture = {
            ...existing.slimFixture,
            status: liveStatus,
            minute: s.minute,
            score: { home: s.homeScore, away: s.awayScore },
            kickOffTime: liveKickOffTime,
          };
          matchedMetaById.set(liveFixture.id, {
            fullMarkets: existing.fullMarkets,
            marketOdds: existing.marketOdds || liveFixture.marketOdds,
          });
          return liveFixture;
        }

        const baseLive: Fixture = {
          id: s.fixtureId.startsWith('fs_') || s.fixtureId.startsWith('mb_') ? s.fixtureId : `fs_${s.fixtureId}`,
          providerId: 'FLASHSCORE',
          league: s.league || 'ALL',
          leagueName: s.leagueName || 'Live In-Play',
          matchDate: todayTargetDate,
          kickOffTime: liveKickOffTime,
          homeTeam: s.homeTeam,
          awayTeam: s.awayTeam,
          status: liveStatus,
          minute: s.minute,
          score: { home: s.homeScore, away: s.awayScore },
          popularityScore: getLeaguePopularityScore(s.league || 'ALL', s.leagueName || 'Live In-Play'),
        };
        return baseLive;
      });
    } else {
      rawLive = this.records
        .filter((r) => r.isLiveInDb)
        .map((r) => {
          matchedMetaById.set(r.slimFixture.id, {
            fullMarkets: r.fullMarkets,
            marketOdds: r.marketOdds || r.slimFixture.marketOdds,
          });
          return r.slimFixture;
        });
    }

    const filtered: Fixture[] = [];
    for (const f of rawLive) {
      if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) continue;
      if (isFavoritesFilter) {
        if (!matchesAnyFavoriteLeague(f.league, f.leagueName, resolvedFavoriteLeagues)) continue;
      } else if (isTopWinningFilter) {
        if (!matchesTopWinningLeagueRefs(f.league, f.leagueName, resolvedTopWinningLeagues)) continue;
      } else if (isExcludeLosingFilter) {
        if (matchesMostLosingLeagueRefs(f.league, f.leagueName, resolvedMostLosingLeagues)) continue;
      } else if (league !== 'ALL' && !matchesLeague(f.league, f.leagueName, league)) {
        continue;
      }
      if (search.length > 0) {
        const blob = `${f.homeTeam || ''} ${f.awayTeam || ''} ${f.leagueName || ''}`.toLowerCase();
        if (!blob.includes(search)) continue;
      }
      const matchedMeta = matchedMetaById.get(f.id);
      const activeMarketPick = resolveMarketPickForMarkets(
        matchedMeta?.fullMarkets,
        marketFilter,
        popularMarkets,
        matchedMeta?.marketOdds
      );
      if (activeMarketPick === null) continue;
      filtered.push(activeMarketPick ? { ...f, activeMarketPick } : f);
    }

    const sorted = sortFixturesForQuery(filtered, sortBy, marketFilter).slice(0, limit);
    const groups = buildGroupsForFixtures(sorted);

    const payloadObj = {
      success: true,
      scrapingBlocked: !isScrapingEnabled(),
      scrapingGate: getScrapingGateState(),
      provider: 'FLASHSCORE',
      count: sorted.length,
      fixtures: sorted,
      groups,
    };

    const jsonPayload = JSON.stringify(payloadObj);
    const etag = makeEtag(jsonPayload);

    this.lruSet(
      this.liveQueryCache,
      cacheKey,
      {
        jsonPayload,
        etag,
        timestamp: Date.now(),
      },
      this.LIVE_QUERY_CACHE_MAX
    );

    return { jsonPayload, etag };
  }

  /**
   * Builds 8 total-odds accumulator categories (4-8, 8-20, 20-50, 50-100, 100-300, 300-600, 600-1200, 1200+)
   * from Today's upcoming predicted fixtures across all market types using ONLY the >=1.20 Melbet odds rule,
   * ranked by log-probability odds efficiency & calibrated engine probability.
   */
  public async getFeaturedHighConfidenceTips(
    forceRefresh = false,
    _probRange?: string,
    _minOdds?: string,
    _dayRange?: string
  ): Promise<{ jsonPayload: string; etag: string }> {
    const todayStr = getUtcDateStr(0);

    const emptyFunnel = (): FeaturedGateFunnel => ({
      evaluatedCount: 0,
      rejectedDataQuality: 0,
      rejectedUnprovenLeague: 0,
      rejectedMarketTier: 0,
      rejectedProbFloor: 0,
      rejectedConsensusGap: 0,
      rejectedOddsUnavailable: 0,
      passedCount: 0,
      todayUpcomingCount: 0,
      over90DataCount: 0,
      over70ProbCount: 0,
      qualifiedPickCount: 0,
    });

    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        evOnly: false,
        regime: 'TOTAL_ODDS',
        batchDate: todayStr,
        dayRange: 'TODAY',
        dayRangeLabel: 'Today Only',
        count: 0,
        totalOdds: 1.0,
        tips: [],
        accumulators: [],
        slateDiagnostics: {
          batchDate: todayStr,
          dayRange: 'TODAY',
          dayRangeLabel: 'Today Only',
          regime: 'TOTAL_ODDS',
          minProbabilityRequired: TOTAL_ODDS_MIN_PREDICTION_PROB,
          minGroupOddsRequired: TOTAL_ODDS_MIN_MELBET_ODD,
          totalUpcomingWithMelbetOdds: 0,
          qualifiedFixtureCount: 0,
          maxAchievableCombinedOdds: 1.0,
          isThinSlate: true,
          thinSlateMessage: 'Database is paused. Resume SQLite to build accumulators.',
          gateFunnel: emptyFunnel(),
        } satisfies FeaturedSlateDiagnostics,
      } satisfies FeaturedTipsResponse);
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }

    if (forceRefresh) {
      this.featuredTipsCache = null;
      this.featuredTipsByRangeCache.clear();
    }

    await this.ensureIndexReady(forceRefresh);

    if (this.featuredTipsCache && !forceRefresh && Date.now() - this.featuredTipsCache.timestamp < 30_000) {
      return {
        jsonPayload: this.featuredTipsCache.jsonPayload,
        etag: this.featuredTipsCache.etag,
      };
    }

    const todayFilter = resolveDateFilter('TODAY');
    const gateFunnel = emptyFunnel();
    const empCalibration = getEmpiricalMarketCalibration();
    const perfRankings = leaguePerformanceDb.getPersistedRankings(false);
    const candidates: TotalOddsCandidateFixture[] = [];
    let totalUpcomingWithMelbetOdds = 0;

    for (const rec of this.records) {
      const f = rec.slimFixture;
      const isSim = isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam);
      if (isSim) continue;
      if (rec.isLiveInDb || isMatchStarted(f)) continue;
      if (!matchesResolvedDateFilter(f, todayFilter)) continue;
      if (!f.hasPrediction || !Array.isArray(rec.fullMarkets) || rec.fullMarkets.length === 0) continue;

      gateFunnel.todayUpcomingCount = (gateFunnel.todayUpcomingCount ?? 0) + 1;
      gateFunnel.evaluatedCount++;

      const completenessScore =
        typeof f.completenessScore === 'number' && Number.isFinite(f.completenessScore)
          ? f.completenessScore
          : 0;
      const matchedPerf = perfRankings.find((p) =>
        isFavoriteLeagueMatch(
          { code: p.leagueCode, name: p.leagueName, country: p.country },
          f.league,
          f.leagueName || f.league
        )
      );
      const leagueAccuracy =
        matchedPerf && matchedPerf.settledCount >= 5 && Number.isFinite(matchedPerf.winRate)
          ? Number((matchedPerf.winRate / 100).toFixed(4))
          : undefined;

      const ml = f.mostLikelyOutcome || f.prediction?.mostLikelyOutcome;
      const mostLikelyMarketKey = ml?.marketKey ? normalizeMarketKey(ml.marketKey) : undefined;
      const convictionTier = ml?.convictionTier;

      // Fix 6 (skipped matches) — thin-data predictions (depth 2–5, shrunk
      // toward the league average) are capped at LOW conviction and must
      // never enter featured accumulators, including via fallback passes.
      if (f.prediction?.thinDataShrunk === true) {
        gateFunnel.rejectedDataQuality++;
        continue;
      }

      // Melbet odds present (required for the >=1.20 odds selection rule)
      if (!rec.marketOdds || rec.marketOdds.provider !== 'MELBET') {
        gateFunnel.rejectedOddsUnavailable++;
        continue;
      }
      totalUpcomingWithMelbetOdds++;

      // Gate: ALL market types, ALL probabilities/completeness, ONLY >=1.20 Melbet odds required
      const picksByKey = new Map<string, QualifiedPredictionPick>();

      for (const market of rec.fullMarkets) {
        if (!market || !market.key || isCoinFlipMarketKey(market.key)) continue;

        const normKey = normalizeMarketKey(market.key);
        const rawProbVal = Number(market.probability ?? 0);
        const rawModelProb = rawProbVal > 1 ? rawProbVal / 100 : rawProbVal;
        if (!Number.isFinite(rawModelProb) || rawModelProb <= 0 || rawModelProb >= 1.0) {
          continue;
        }
        const modelProb =
          empCalibration.totalFinishedMatches >= 25
            ? applyMarketCalibration(rawModelProb, normKey, empCalibration)
            : rawModelProb;

        if (!Number.isFinite(modelProb) || modelProb <= 0 || modelProb >= 1.0) {
          continue;
        }

        const melbetOdd = extractMelbetOddsServer(market.key, rec.marketOdds);
        if (melbetOdd === null || melbetOdd < TOTAL_ODDS_MIN_MELBET_ODD - 1e-6) {
          continue;
        }

        const marketCategory = getHistoryMarketCategory(normKey);
        const evEdge = Number((modelProb * melbetOdd - 1).toFixed(4));
        const fairOdds = Number(Math.max(1.01, 1 / modelProb).toFixed(2));
        const impliedProb = Number((1 / melbetOdd).toFixed(4));
        const isMostLikely = Boolean(market.isMostLikely || (mostLikelyMarketKey && normKey === mostLikelyMarketKey));

        const pick: QualifiedPredictionPick = {
          market: {
            ...market,
            probability: Number(modelProb.toFixed(4)),
            marketOdds: melbetOdd,
            evEdge,
            isPositiveEV: evEdge > 0,
            isMostLikely,
          },
          marketKey: normKey,
          marketCategory,
          modelProb: Number(modelProb.toFixed(4)),
          melbetOdds: Number(melbetOdd.toFixed(2)),
          fairOdds,
          impliedProb,
          evEdge,
        };

        const scoreCtx = {
          leagueAccuracy,
          convictionTier,
          completenessScore,
          isMostLikely,
        };
        const existing = picksByKey.get(normKey);
        if (
          !existing ||
          computePickEfficiencyScore(pick, scoreCtx) >
            computePickEfficiencyScore(existing, scoreCtx)
        ) {
          picksByKey.set(normKey, pick);
        }
      }

      const qualifiedPicks = Array.from(picksByKey.values()).sort((a, b) => {
        const effDiff =
          computePickEfficiencyScore(b, { leagueAccuracy, convictionTier, completenessScore }) -
          computePickEfficiencyScore(a, { leagueAccuracy, convictionTier, completenessScore });
        if (Math.abs(effDiff) > 1e-6) return effDiff;
        if (Math.abs(b.modelProb - a.modelProb) > 1e-6) return b.modelProb - a.modelProb;
        if (Math.abs(b.melbetOdds - a.melbetOdds) > 1e-6) return b.melbetOdds - a.melbetOdds;
        return a.marketKey.localeCompare(b.marketKey);
      });

      if (qualifiedPicks.length === 0) {
        gateFunnel.rejectedOddsUnavailable++;
        continue;
      }

      gateFunnel.passedCount++;
      gateFunnel.qualifiedPickCount = (gateFunnel.qualifiedPickCount ?? 0) + qualifiedPicks.length;

      candidates.push({
        fixture: f,
        completenessScore,
        picks: qualifiedPicks,
        primaryPick: qualifiedPicks[0],
        leagueAccuracy,
        convictionTier,
        mostLikelyMarketKey,
      });
    }

    candidates.sort((a, b) => {
      const effDiff =
        computePickEfficiencyScore(b.primaryPick, {
          leagueAccuracy: b.leagueAccuracy,
          convictionTier: b.convictionTier,
          completenessScore: b.completenessScore,
        }) -
        computePickEfficiencyScore(a.primaryPick, {
          leagueAccuracy: a.leagueAccuracy,
          convictionTier: a.convictionTier,
          completenessScore: a.completenessScore,
        });
      if (Math.abs(effDiff) > 1e-6) return effDiff;
      const probDiff = b.primaryPick.modelProb - a.primaryPick.modelProb;
      if (Math.abs(probDiff) > 1e-6) return probDiff;
      return b.primaryPick.melbetOdds - a.primaryPick.melbetOdds;
    });

    const { accumulators } = buildTotalOddsAccumulators({
      batchDate: todayStr,
      candidates,
      specs: TOTAL_ODDS_CATEGORY_SPECS,
    });

    const tips: FeaturedTipDTO[] = candidates.map((cand) => {
      const f = cand.fixture;
      const ml = f.mostLikelyOutcome || f.prediction?.mostLikelyOutcome;
      const best = cand.primaryPick;
      return {
        fixture: f,
        market: best.market,
        odds: best.melbetOdds,
        hasScrapedOdds: true,
        evEdge: best.evEdge,
        fairOdds: best.fairOdds,
        impliedProb: best.impliedProb,
        kellyStakeFraction: 0,
        leagueAccuracy: cand.leagueAccuracy,
        convictionTier: ml?.convictionTier,
        convictionScore: ml?.convictionScore,
        compositeScore: Number((best.modelProb * 100).toFixed(2)),
        tiers: [],
        effectiveProb: best.modelProb,
        completenessScore: cand.completenessScore,
        regime: 'TOTAL_ODDS',
      };
    });

    // Store all additional qualifying >=1.20 markets per fixture for UI browsing
    const comboMarketsByFixture: Record<string, FeaturedTipComboOptionDTO[]> = {};
    for (const cand of candidates) {
      if (cand.picks.length > 1) {
        comboMarketsByFixture[cand.fixture.id] = cand.picks.slice(1).map((p) => ({
          market: p.market,
          odds: p.melbetOdds,
          hasScrapedOdds: true,
          evEdge: p.evEdge,
          fairOdds: p.fairOdds,
          isPositiveEV: p.evEdge > 0,
          kellyStakeFraction: 0,
        }));
      }
    }

    for (const acc of accumulators) {
      if (!acc.available) continue;
      const tierFixtureIds = new Set(acc.legs.map((l) => l.fixtureId));
      for (const tip of tips) {
        if (tierFixtureIds.has(tip.fixture.id)) {
          tip.tiers = [...(tip.tiers || []), acc.tier];
        }
      }
    }

    const maxAchievableCombinedOdds =
      candidates.length === 0
        ? 1.0
        : Number(
            Math.min(
              999_999,
              candidates.reduce((acc, c) => acc * Math.max(...c.picks.map((p) => p.melbetOdds)), 1.0)
            ).toFixed(2)
          );

    const availableTiersCount = accumulators.filter((a) => a.available).length;
    const isThinSlate = availableTiersCount < accumulators.length;

    let thinSlateMessage: string | undefined;
    if (candidates.length === 0) {
      thinSlateMessage =
        gateFunnel.evaluatedCount === 0
          ? 'No predicted upcoming fixtures scheduled for today.'
          : `${gateFunnel.evaluatedCount} today predictions checked · 0 had a market with ≥1.20 Melbet odds.`;
    } else if (availableTiersCount < accumulators.length) {
      const missingLabels = accumulators
        .filter((a) => !a.available)
        .map((a) => a.label.replace(' Odds', ''))
        .join(', ');
      thinSlateMessage = `${availableTiersCount} of ${accumulators.length} total-odds accumulators built from ${candidates.length} qualifying today match${candidates.length === 1 ? '' : 'es'}. Unavailable: ${missingLabels}.`;
    }

    const slateDiagnostics: FeaturedSlateDiagnostics = {
      batchDate: todayStr,
      dayRange: 'TODAY',
      dayRangeLabel: 'Today Only',
      regime: 'TOTAL_ODDS',
      minProbabilityRequired: TOTAL_ODDS_MIN_PREDICTION_PROB,
      minGroupOddsRequired: TOTAL_ODDS_MIN_MELBET_ODD,
      totalUpcomingWithMelbetOdds,
      qualifiedFixtureCount: candidates.length,
      maxAchievableCombinedOdds,
      isThinSlate,
      gateFunnel,
      ...(thinSlateMessage ? { thinSlateMessage } : {}),
    };

    const nowIso = new Date().toISOString();
    const legRecords: FeaturedTipLegRecord[] = tips.map((tip) => ({
      id: `${todayStr}_${cleanFixtureId(tip.fixture.id)}`,
      batchDate: todayStr,
      fixtureId: tip.fixture.id,
      league: tip.fixture.league,
      leagueName: tip.fixture.leagueName || tip.fixture.league,
      homeTeam: tip.fixture.homeTeam,
      awayTeam: tip.fixture.awayTeam,
      matchDate: normalizeDateStr(tip.fixture.matchDate),
      kickOffTime: tip.fixture.kickOffTime || 'TBD',
      timestamp: tip.fixture.timestamp,
      marketKey: tip.market.key,
      marketName: tip.market.name,
      modelProb: Number((tip.market.probability ?? 0).toFixed(4)),
      regime: 'TOTAL_ODDS',
      melbetOdds: Number(tip.odds.toFixed(2)),
      fairOdds: Number(tip.fairOdds.toFixed(2)),
      evEdge: Number(tip.evEdge.toFixed(4)),
      kellyFraction: 0,
      compositeScore: Number((tip.compositeScore ?? 70).toFixed(2)),
      convictionTier: tip.convictionTier,
      convictionScore: tip.convictionScore,
      effectiveProb: tip.effectiveProb,
      completenessScore: tip.completenessScore,
      tiers: tip.tiers || [],
      status: 'PENDING',
      homeScore: null,
      awayScore: null,
      snapshotLocked: false,
      createdAt: nowIso,
      settledAt: null,
    }));

    featuredTipsDb.saveDailySnapshot(todayStr, legRecords, accumulators);

    const payloadObj: FeaturedTipsResponse = {
      success: true,
      evOnly: false,
      regime: 'TOTAL_ODDS',
      batchDate: todayStr,
      dayRange: 'TODAY',
      dayRangeLabel: 'Today Only',
      count: tips.length,
      totalOdds: maxAchievableCombinedOdds,
      tips,
      accumulators,
      slateDiagnostics,
      comboMarketsByFixture,
    };

    const jsonPayload = JSON.stringify(payloadObj);
    const etag = makeEtag(jsonPayload);

    this.featuredTipsCache = {
      jsonPayload,
      etag,
      timestamp: Date.now(),
    };

    return { jsonPayload, etag };
  }

  public async getFeaturedTipsEvaluation(forceRefresh = false): Promise<{ jsonPayload: string; etag: string }> {
    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        summary: createEmptyFeaturedEvaluationSummary(),
        accumulators: [],
        legs: [],
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }

    if (forceRefresh) {
      this.featuredEvaluationCache = null;
    }

    if (this.featuredEvaluationCache && !forceRefresh) {
      void predictionsDb.reconcileStaleMatches(false).catch(() => {});
      if (Date.now() - this.featuredEvaluationCache.timestamp < 20_000) {
        return {
          jsonPayload: this.featuredEvaluationCache.jsonPayload,
          etag: this.featuredEvaluationCache.etag,
        };
      }
    }

    if (forceRefresh) {
      await Promise.race([
        predictionsDb.reconcileStaleMatches(false).catch(() => 0),
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);
    } else {
      void predictionsDb.reconcileStaleMatches(false).catch(() => {});
    }
    const report = featuredTipsDb.getEvaluationReport();
    const jsonPayload = JSON.stringify(report);
    const etag = makeEtag(jsonPayload);

    this.featuredEvaluationCache = {
      jsonPayload,
      etag,
      timestamp: Date.now(),
    };

    return { jsonPayload, etag };
  }

  public async getValueEdgeEvaluation(forceRefresh = false): Promise<{ jsonPayload: string; etag: string }> {
    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        summary: createEmptyValueEdgeSummary(),
        recommendations: [],
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }

    if (forceRefresh) {
      this.valueEdgeEvaluationCache = null;
    }

    if (this.valueEdgeEvaluationCache && !forceRefresh) {
      void predictionsDb.reconcileStaleMatches(false).catch(() => {});
      if (Date.now() - this.valueEdgeEvaluationCache.timestamp < 20_000) {
        return {
          jsonPayload: this.valueEdgeEvaluationCache.jsonPayload,
          etag: this.valueEdgeEvaluationCache.etag,
        };
      }
    }

    if (forceRefresh) {
      await Promise.race([
        predictionsDb.reconcileStaleMatches(false).catch(() => 0),
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);
    } else {
      void predictionsDb.reconcileStaleMatches(false).catch(() => {});
    }
    const report = valueEdgeDb.getEvaluationReport();
    const jsonPayload = JSON.stringify(report);
    const etag = makeEtag(jsonPayload);

    this.valueEdgeEvaluationCache = {
      jsonPayload,
      etag,
      timestamp: Date.now(),
    };

    return { jsonPayload, etag };
  }

  public async reconcileValueEdgeEvaluation(): Promise<{
    updatedCount: number;
    lockedCount: number;
    seededCount: number;
  }> {
    if (!isSqliteEnabled()) {
      return { updatedCount: 0, lockedCount: 0, seededCount: 0 };
    }
    this.valueEdgeEvaluationCache = null;
    await predictionsDb.reconcileStaleMatches();
    const seededCount = valueEdgeDb.seedFromExistingUpcomingFixtures();
    const { updatedCount, lockedCount } = valueEdgeDb.reconcileValueEdgeOutcomes();
    return { updatedCount, lockedCount, seededCount };
  }

  /**
   * Slims, filters, sorts, and pre-groups historical predictions on the server so History scope has zero client computation.
   */
  public async queryHistoryFixtures(params?: {
    league?: string;
    favoriteLeagues?: Array<string | FavoriteLeagueEntry>;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
    dateFilter?: string;
    limit?: number;
    page?: number;
    pageSize?: number;
    forceRefresh?: boolean;
  }): Promise<{ jsonPayload: string; etag: string }> {
    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        provider: 'PREDICTIONS_DB',
        count: 0,
        matches: [],
        groups: [],
        summary: {
          upcomingFixturesInDb: 0,
          totalPredictions: 0,
          upcomingPredictions: 0,
          livePredictions: 0,
          completedWithScore: 0,
          completedAwaitingScore: 0,
        },
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }

    const rawPage = params?.page !== undefined ? Math.floor(Number(params.page)) : undefined;
    const rawPageSize = params?.pageSize !== undefined ? Math.floor(Number(params.pageSize)) : undefined;
    const usePagination = Boolean(
      rawPage !== undefined && Number.isFinite(rawPage) && rawPage >= 1 &&
      rawPageSize !== undefined && Number.isFinite(rawPageSize) && rawPageSize >= 1
    );
    const reqPage = usePagination ? rawPage! : undefined;
    const reqPageSize = usePagination ? Math.min(200, Math.max(1, rawPageSize!)) : undefined;

    const historyCacheKey = JSON.stringify({
      v: this.indexVersion,
      league: params?.league || 'ALL',
      fav: params?.league?.toUpperCase() === 'FAVORITES' ? (params?.favoriteLeagues || []) : undefined,
      search: (params?.search || '').trim().toLowerCase(),
      sortBy: (params?.sortBy || 'DEFAULT').toUpperCase(),
      marketFilter: (params?.marketFilter || 'MOST_LIKELY').toUpperCase(),
      popularMarkets: params?.popularMarkets,
      dateFilter: params?.dateFilter || 'ALL',
      limit: params?.limit ?? 300,
      page: reqPage,
      pageSize: reqPageSize,
    });

    // Fast path: return cached history immediately without waiting on reconciliation
    if (!params?.forceRefresh) {
      const cachedHistory = this.lruGet(this.historyQueryCache, historyCacheKey);
      if (cachedHistory) {
        void predictionsDb.reconcileStaleMatches(false).catch(() => {});
        void predictionsDb.syncPendingPredictionResultsFromRemote(false).catch(() => {});
        return {
          jsonPayload: cachedHistory.jsonPayload,
          etag: cachedHistory.etag,
        };
      }
      const inFlight = this.historyQueryInFlight.get(historyCacheKey);
      if (inFlight) {
        return inFlight;
      }
    }

    const buildTask = async (): Promise<{ jsonPayload: string; etag: string }> => {
      await db.init();
      await predictionsDb.init();
      if (params?.forceRefresh) {
        await Promise.race([
          (async () => {
            await predictionsDb.reconcileStaleMatches(false);
            await predictionsDb.reconcileAndSyncResults({ force: true });
          })().catch((err) => {
            console.warn('[FixturesWorker] Forced remote history sync notice:', err?.message || err);
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 8000)),
        ]);
      } else {
        // Trigger local & remote reconciliation non-blocking so history reads never stall
        void predictionsDb.reconcileStaleMatches(false).catch(() => {});
        void predictionsDb.syncPendingPredictionResultsFromRemote(false).catch(() => {});
      }

      const upperLeague = String(params?.league || '').toUpperCase();
      const isFavoritesFilter = upperLeague === 'FAVORITES';
      const isTopWinningFilter = upperLeague === 'TOP_WINNING';
      const isExcludeLosingFilter = upperLeague === 'EXCLUDE_LOSING';
      const activeSettings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
      const resolvedFavoriteLeagues = isFavoritesFilter
        ? (params?.favoriteLeagues && params.favoriteLeagues.length > 0
            ? params.favoriteLeagues
            : activeSettings.favoriteLeagues || [])
        : [];
      const resolvedTopWinningLeagues = isTopWinningFilter
        ? this.getTopWinningLeagueRefs()
        : [];
      const resolvedMostLosingLeagues = isExcludeLosingFilter
        ? this.getMostLosingLeagueRefs()
        : [];
      const fetchAllForFilter = isFavoritesFilter || isTopWinningFilter || isExcludeLosingFilter;
      const effectiveLimit = params?.limit === 0 ? 0 : (params?.limit || 300);
      const rawMatches = await predictionsDb.getHistoricalPredictionsAsync({
        league: fetchAllForFilter ? undefined : params?.league,
        limit: fetchAllForFilter ? 0 : effectiveLimit,
      });
      const cachedOddsMap = db.getBatchMatchOddsCache(rawMatches.map((m) => m.id));

      // Lazy, date-bucketed upcoming Melbet odds pool (only loaded if a match actually needs fallback)
      let upcomingPoolLoaded = false;
      let upcomingPoolCount = 0;
      const exactTeamDateOdds = new Map<string, ScrapedMarketOdds>();
      const upcomingByDate = new Map<string, Array<{ homeTeam: string; awayTeam: string; matchDate: string; odds: ScrapedMarketOdds }>>();
      const ensureUpcomingOddsPool = () => {
        if (upcomingPoolLoaded) return;
        upcomingPoolLoaded = true;
        const pool = db.getUpcomingMelbetTeamDatePool();
        upcomingPoolCount = pool.length;
        for (const entry of pool) {
          const key = `${entry.homeTeam.trim().toLowerCase()}|${entry.awayTeam.trim().toLowerCase()}|${entry.matchDate}`;
          if (!exactTeamDateOdds.has(key)) exactTeamDateOdds.set(key, entry.odds);
          if (entry.matchDate) {
            let bucket = upcomingByDate.get(entry.matchDate);
            if (!bucket) {
              bucket = [];
              upcomingByDate.set(entry.matchDate, bucket);
            }
            bucket.push(entry);
          }
        }
      };
      const resolveTeamDateMelbetOdds = (homeTeam: string, awayTeam: string, matchDate: string): ScrapedMarketOdds | undefined => {
        if (!homeTeam || !awayTeam) return undefined;
        ensureUpcomingOddsPool();
        if (upcomingPoolCount === 0) return undefined;
        const normDate = normalizeDateStr(matchDate || '');
        const exactKey = `${homeTeam.trim().toLowerCase()}|${awayTeam.trim().toLowerCase()}|${normDate}`;
        const exact = exactTeamDateOdds.get(exactKey);
        if (exact) return exact;
        if (!normDate) return undefined;
        const base = new Date(`${normDate}T12:00:00Z`);
        if (isNaN(base.getTime())) return undefined;
        const dates = [getUtcDateStr(-1, base), normDate, getUtcDateStr(1, base)];
        let best: { score: number; odds: ScrapedMarketOdds } | null = null;
        for (const d of dates) {
          const bucket = upcomingByDate.get(d);
          if (!bucket) continue;
          for (const cand of bucket) {
            const hScore = teamMatchScore(homeTeam, cand.homeTeam);
            if (hScore < 80) continue;
            const aScore = teamMatchScore(awayTeam, cand.awayTeam);
            if (aScore < 80) continue;
            const combined = hScore + aScore;
            if (!best || combined > best.score) {
              best = { score: combined, odds: cand.odds };
            }
          }
        }
        return best?.odds;
      };
      const summary = predictionsDb.getEvaluationSummary();

      const search = (params?.search || '').trim().toLowerCase();
      const sortBy = (params?.sortBy || 'DEFAULT').toUpperCase();
      const marketFilter = (params?.marketFilter || 'MOST_LIKELY').toUpperCase();
      const popularMarkets =
        marketFilter === 'POPULAR' && Array.isArray(params?.popularMarkets)
          ? params.popularMarkets.slice(0, 3)
          : undefined;
      const resolvedDate = params?.dateFilter && params.dateFilter !== 'ALL' ? resolveDateFilter(params.dateFilter) : null;

      const slimmed: Fixture[] = [];
      let loopIdx = 0;
      for (const m of rawMatches) {
        loopIdx++;
        if ((loopIdx & 31) === 31) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (!m.prediction) continue;
        if (isSimulationLeague(m.league, m.leagueName, undefined, m.leagueUrl, m.stage, m.homeTeam, m.awayTeam)) continue;
        if (isFavoritesFilter && !matchesAnyFavoriteLeague(m.league, m.leagueName, resolvedFavoriteLeagues)) continue;
        if (isTopWinningFilter && !matchesTopWinningLeagueRefs(m.league, m.leagueName, resolvedTopWinningLeagues)) continue;
        if (isExcludeLosingFilter && matchesMostLosingLeagueRefs(m.league, m.leagueName, resolvedMostLosingLeagues)) continue;
        if (resolvedDate && !matchesResolvedDateFilter(m, resolvedDate)) continue;
        if (search.length > 0) {
          const blob = `${m.homeTeam || ''} ${m.awayTeam || ''} ${m.leagueName || ''}`.toLowerCase();
          if (!blob.includes(search)) continue;
        }
        const cleanId = cleanFixtureId(m.id);
        const resolvedMelbetOdds =
          (m.marketOdds?.provider === 'MELBET' ? m.marketOdds : undefined) ||
          (m.prediction?.marketOdds?.provider === 'MELBET' ? m.prediction.marketOdds : undefined) ||
          cachedOddsMap.get(cleanId) ||
          cachedOddsMap.get(m.id) ||
          cachedOddsMap.get(`fs_${cleanId}`) ||
          cachedOddsMap.get(`mb_${cleanId}`) ||
          cachedOddsMap.get(`hist_${cleanId}`) ||
          cachedOddsMap.get(`fs_hist_${cleanId}`) ||
          cachedOddsMap.get(`scraped_${cleanId}`) ||
          resolveTeamDateMelbetOdds(m.homeTeam, m.awayTeam, m.matchDate);

        const { slimFixture } = buildSlimFixture(m, m.timestamp, activeSettings);
        if (resolvedMelbetOdds?.provider === 'MELBET') {
          slimFixture.marketOdds = resolvedMelbetOdds;
        }
        const hasStoredOverUnder = Array.isArray(m.markets) && m.markets.some((mk) => mk.key === 'OVER_25');
        const hasStoredCombos = Array.isArray(m.markets) && m.markets.some((mk) => String(mk.key || '').startsWith('COMBO_'));
        const rawMarketsSource =
          m.markets && m.markets.length > 0 && hasStoredOverUnder && hasStoredCombos
            ? m.markets
            : ApexEngine.calculateMarkets(
                m.prediction,
                activeSettings,
                m.homeTeam,
                m.awayTeam,
                resolvedMelbetOdds,
                {
                  effectiveMinDepth: inferEffectiveMinDepthFromPrediction(m.prediction, m.mostLikelyOutcome),
                  leagueRule:
                    m.prediction.leagueRuleContext ||
                    (isSqliteEnabled() ? db.getLeagueRule(m.league, m.leagueName) : null) ||
                    resolveTierRuleFallback(m.league, m.leagueName, m.stage),
                }
              ).markets;
        const rawMarkets = (rawMarketsSource || []).filter((mk) => !isDisallowedMarketKey(mk.key) && mk.key !== 'DOUBLE_CHANCE_12');
        const hasTrustedMelbetSource =
          resolvedMelbetOdds?.provider === 'MELBET' ||
          m.marketOdds?.provider === 'MELBET' ||
          m.prediction?.marketOdds?.provider === 'MELBET';
        if (rawMarkets.length > 0) {
          slimFixture.markets = rawMarkets.map((mk) => {
            const melbetExtracted = extractMelbetOddsServer(mk.key, resolvedMelbetOdds) ?? undefined;
            const storedTrustedOdd =
              hasTrustedMelbetSource &&
              typeof mk.marketOdds === 'number' &&
              Number.isFinite(mk.marketOdds) &&
              mk.marketOdds > 1.01 &&
              mk.marketOdds <= 100
                ? Number(mk.marketOdds.toFixed(2))
                : undefined;
            const marketOdd = melbetExtracted ?? storedTrustedOdd;
            return {
              key: mk.key,
              name: mk.name,
              probability: Number(Number(mk.probability ?? 0).toFixed(3)),
              isBanker: Boolean(mk.isBanker),
              ...(marketOdd !== undefined ? { marketOdds: marketOdd } : {}),
            };
          });
        }
        const activeMarketPick = resolveMarketPickForMarkets(slimFixture.markets || rawMarkets, marketFilter, popularMarkets);
        if (activeMarketPick === null) continue;
        if (activeMarketPick) {
          slimFixture.activeMarketPick = activeMarketPick;
        }
        slimmed.push(slimFixture);
        if (fetchAllForFilter && effectiveLimit > 0 && slimmed.length >= effectiveLimit) {
          break;
        }
      }

      const sorted = sortFixturesForQuery(slimmed, sortBy, marketFilter);
      const totalCount = sorted.length;
      const pagedMatches =
        usePagination && reqPage && reqPageSize
          ? sorted.slice((reqPage - 1) * reqPageSize, reqPage * reqPageSize)
          : sorted;
      const groups = buildGroupsForFixtures(pagedMatches);
      const totalPages = usePagination && reqPageSize ? Math.max(1, Math.ceil(totalCount / reqPageSize)) : 1;

      const payloadObj: Record<string, any> = {
        success: true,
        provider: 'PREDICTIONS_DB',
        count: totalCount,
        matches: pagedMatches,
        groups,
        summary,
      };
      if (usePagination && reqPage && reqPageSize) {
        payloadObj.totalCount = totalCount;
        payloadObj.page = reqPage;
        payloadObj.pageSize = reqPageSize;
        payloadObj.totalPages = totalPages;
        payloadObj.hasMore = reqPage < totalPages;
      }

      const jsonPayload = JSON.stringify(payloadObj);
      const etag = makeEtag(jsonPayload);
      this.lruSet(
        this.historyQueryCache,
        historyCacheKey,
        {
          jsonPayload,
          etag,
          timestamp: Date.now(),
        },
        this.HISTORY_QUERY_CACHE_MAX
      );
      return { jsonPayload, etag };
    };

    const taskPromise = buildTask().finally(() => {
      if (this.historyQueryInFlight.get(historyCacheKey) === taskPromise) {
        this.historyQueryInFlight.delete(historyCacheKey);
      }
    });
    if (!params?.forceRefresh) {
      this.historyQueryInFlight.set(historyCacheKey, taskPromise);
    }
    return taskPromise;
  }

  /**
   * Returns pre-sorted global & upcoming leagues catalog from SQLite and in-memory index.
   */
  public async getSortedLeaguesCatalog(): Promise<{ jsonPayload: string; etag: string }> {
    const sqliteActive = isSqliteEnabled();
    if (!sqliteActive) {
      this.leaguesCatalogCache = null;
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        count: 0,
        leagues: [],
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }
    await db.init();
    await predictionsDb.init();

    if (this.leaguesCatalogCache) {
      return {
        jsonPayload: this.leaguesCatalogCache.jsonPayload,
        etag: this.leaguesCatalogCache.etag,
      };
    }

    const parseCountryAndName = (rawName: string, fallbackStage?: string): { name: string; country: string } => {
      const trimmed = String(rawName || '').trim();
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const prefix = trimmed.slice(0, colonIdx).trim();
        const suffix = trimmed.slice(colonIdx + 1).trim();
        if (suffix) {
          return {
            country: prefix.replace(/\b\w/g, (c) => c.toUpperCase()),
            name: suffix,
          };
        }
      }
      const stageTrimmed = String(fallbackStage || '').trim();
      const stageColon = stageTrimmed.indexOf(':');
      if (stageColon > 0) {
        return {
          country: stageTrimmed.slice(0, stageColon).trim(),
          name: trimmed,
        };
      }
      return {
        country: stageTrimmed || 'Global',
        name: trimmed,
      };
    };

    if (isScrapingEnabled() && !melbetOddsService.hasActiveMelbetLeaguesLoaded()) {
      void melbetOddsService
        .getActiveMelbetLeagues()
        .then((list) => {
          if (list && list.length > 0) {
            this.leaguesCatalogCache = null;
            this.standingsCatalogCache = null;
          }
        })
        .catch(() => {});
    }
    const melbetLoaded = melbetOddsService.hasActiveMelbetLeaguesLoaded();
    const isAllowedOnLeagueList = (code?: string, name?: string, country?: string, url?: string, stage?: string): boolean => {
      if (isSimulationLeague(code, name, country, url, stage)) return false;
      if (isHardExcludedMatch(code, name, country, url, stage)) return false;
      if (melbetLoaded && !melbetOddsService.isLeagueOnMelbet(code, name, country, stage)) {
        return false;
      }
      return true;
    };

    const map = new Map<string, { code: string; name: string; country?: string }>();
    if (melbetLoaded) {
      // Single canonical league list: Melbet active championships only
      for (const ml of melbetOddsService.getCachedMelbetLeagues()) {
        const key = String(ml.code || '').toLowerCase().trim();
        if (!key || key === 'all') continue;
        if (!isHardExcludedMatch(ml.code, ml.name, ml.country, undefined, ml.rawTitle) && !map.has(key)) {
          const parsed = parseCountryAndName(ml.name, ml.country);
          map.set(key, {
            code: ml.code,
            name: parsed.name,
            country: ml.country && ml.country !== 'International' ? ml.country : parsed.country,
          });
        }
      }
    } else {
      // Cold-start fallback before first Melbet league list load
      for (const l of getCanonicalLeagues()) {
        if (isAllowedOnLeagueList(l.code, l.name, l.country)) {
          const parsed = parseCountryAndName(l.name, l.country);
          map.set(l.code.toLowerCase(), {
            code: l.code,
            name: parsed.name,
            country: l.country && l.country !== 'International' ? l.country : parsed.country,
          });
        }
      }

      if (sqliteActive) {
        try {
          const dbLeagues = db.getAllUpcomingLeagues ? db.getAllUpcomingLeagues() : [];
          for (const dl of dbLeagues) {
            if (dl.league && dl.leagueName) {
              const code = String(dl.league).trim();
              const rawName = String(dl.leagueName).trim();
              const key = code.toLowerCase();
              const parsed = parseCountryAndName(rawName, dl.stage);
              if (isAllowedOnLeagueList(code, rawName, parsed.country, undefined, dl.stage)) {
                if (!map.has(key)) {
                  map.set(key, {
                    code,
                    name: parsed.name,
                    country: parsed.country,
                  });
                }
              }
            }
          }
        } catch (e) {
          console.warn('[FixturesWorker] Error loading db leagues catalog:', e);
        }
      }

      if (this.records.length > 0) {
        for (const r of this.records) {
          const f = r.slimFixture;
          if (f.league && f.leagueName) {
            const code = String(f.league).trim();
            const rawName = String(f.leagueName).trim();
            const key = code.toLowerCase();
            const parsed = parseCountryAndName(rawName, f.stage);
            if (isAllowedOnLeagueList(code, rawName, parsed.country, f.leagueUrl, f.stage)) {
              if (!map.has(key)) {
                map.set(key, {
                  code,
                  name: parsed.name,
                  country: parsed.country,
                });
              }
            }
          }
        }
      }
    }

    const rankedHistory = sqliteActive ? this.getRankedHistoricalLeagues() : [];
    const catalogList: LeagueOptionDTO[] = Array.from(map.values()).map((item) => ({ ...item }));

    // Build O(1) bucket index so matching rankedHistory -> catalogList avoids O(N * M) linear scans
    const catalogBuckets = new Map<string, LeagueOptionDTO[]>();
    const addCatalogToBuckets = (entry: LeagueOptionDTO) => {
      const keys = new Set<string>();
      const cCode = cleanStr(entry.code || '');
      if (cCode) keys.add(`c:${cCode}`);
      for (const alias of getLeagueAliases(entry.code || '')) {
        const ca = cleanStr(alias);
        if (ca) keys.add(`c:${ca}`);
      }
      const cName = cleanStr(entry.name || '');
      if (cName) keys.add(`n:${cName}`);
      const cCountry = cleanStr(entry.country || '');
      if (cCountry && cName) keys.add(`c:${cCountry}_${cName}`);
      for (const k of keys) {
        let list = catalogBuckets.get(k);
        if (!list) {
          list = [];
          catalogBuckets.set(k, list);
        }
        if (!list.includes(entry)) list.push(entry);
      }
    };
    const genericCountrySet = new Set(['global', 'international', 'world']);
    const normCountry = (c?: string): string => {
      const cleaned = cleanStr(c || '');
      return cleaned && !genericCountrySet.has(cleaned) ? cleaned : '';
    };

    const findCatalogMatches = (code?: string, name?: string, country?: string): LeagueOptionDTO[] => {
      const keys = new Set<string>();
      const cCode = cleanStr(code || '');
      if (cCode) keys.add(`c:${cCode}`);
      for (const alias of getLeagueAliases(code || '')) {
        const ca = cleanStr(alias);
        if (ca) keys.add(`c:${ca}`);
      }
      const cName = cleanStr(name || '');
      if (cName) keys.add(`n:${cName}`);
      const cCountry = cleanStr(country || '');
      if (cCountry && cName) keys.add(`c:${cCountry}_${cName}`);

      const targetCountry = normCountry(country);
      const seen = new Set<LeagueOptionDTO>();
      const hits: LeagueOptionDTO[] = [];
      for (const k of keys) {
        const list = catalogBuckets.get(k);
        if (!list) continue;
        for (const entry of list) {
          if (seen.has(entry)) continue;
          seen.add(entry);
          const entryCountry = normCountry(entry.country);
          if (targetCountry && entryCountry && targetCountry !== entryCountry) {
            continue;
          }
          if (
            (cCode && cleanStr(entry.code) === cCode) ||
            (cCode && getLeagueAliases(entry.code).some((a) => cleanStr(a) === cCode)) ||
            isFavoriteLeagueMatch({ code: code || name || '', name: name || code || '', country }, entry.code, entry.name, entry.country)
          ) {
            hits.push(entry);
          }
        }
      }
      return hits;
    };

    for (const entry of catalogList) {
      addCatalogToBuckets(entry);
    }

    // Always include persisted Top Winning / Most Losing leagues (including manual additions & custom leagues),
    // and during cold-start before Melbet list loads also include all remaining historical leagues.
    for (const hist of rankedHistory) {
      const isRankedTier = Boolean(hist.isTopWinning || hist.isMostLosing);
      if (!isRankedTier && melbetLoaded) continue;
      const existingMatches = findCatalogMatches(hist.code, hist.name, hist.country);
      if (existingMatches.length === 0) {
        const allowAppend = isRankedTier
          ? !isSimulationLeague(hist.code, hist.name, hist.country)
          : isAllowedOnLeagueList(hist.code, hist.name, hist.country);
        if (allowAppend) {
          const newEntry: LeagueOptionDTO = {
            code: hist.code || hist.name,
            name: hist.name,
            country: hist.country || 'Global',
          };
          catalogList.push(newEntry);
          addCatalogToBuckets(newEntry);
        }
      }
    }

    // Attach prediction history win/loss results and assign each topWinningRank & mostLosingRank at most once
    const assignedWinRanks = new Set<number>();
    const assignedLossRanks = new Set<number>();
    const assignedRankedHistory = new Set<typeof rankedHistory[number]>();

    const applyStatsToEntries = (entries: LeagueOptionDTO[], hist: typeof rankedHistory[number]) => {
      for (const entry of entries) {
        entry.historyWon = hist.won;
        entry.historyLost = hist.lost;
        entry.historyVoid = hist.voidCount;
        entry.historySettled = hist.settled;
        entry.historyWinRate = hist.winRate;
        entry.historyLossRate = hist.lossRate;
      }
    };

    const assignRankToEntry = (target: LeagueOptionDTO, hist: typeof rankedHistory[number]) => {
      if (
        hist.isTopWinning &&
        hist.topWinningRank !== undefined &&
        !assignedWinRanks.has(hist.topWinningRank)
      ) {
        assignedWinRanks.add(hist.topWinningRank);
        target.isTopWinning = true;
        target.topWinningRank = hist.topWinningRank;
      }

      if (
        hist.isMostLosing &&
        hist.mostLosingRank !== undefined &&
        !assignedLossRanks.has(hist.mostLosingRank) &&
        !target.isTopWinning
      ) {
        assignedLossRanks.add(hist.mostLosingRank);
        target.isMostLosing = true;
        target.mostLosingRank = hist.mostLosingRank;
      }
    };

    // Pass 1: Claim exact code matches first so canonical league codes never lose their rank to aliases
    for (const hist of rankedHistory) {
      const histCodeLower = String(hist.code || '').trim().toLowerCase();
      if (!histCodeLower) continue;
      const matchingEntries = findCatalogMatches(hist.code, hist.name, hist.country);
      if (matchingEntries.length === 0) continue;

      const exactUnassigned = matchingEntries.find(
        (entry) =>
          !entry.isTopWinning &&
          !entry.isMostLosing &&
          String(entry.code || '').trim().toLowerCase() === histCodeLower
      );
      if (exactUnassigned) {
        applyStatsToEntries(matchingEntries, hist);
        if (hist.isTopWinning || hist.isMostLosing) {
          assignRankToEntry(exactUnassigned, hist);
        }
        assignedRankedHistory.add(hist);
      }
    }

    // Pass 2: Assign remaining historical leagues & append a dedicated entry if all matches already hold another rank
    for (const hist of rankedHistory) {
      if (assignedRankedHistory.has(hist)) continue;
      const matchingEntries = findCatalogMatches(hist.code, hist.name, hist.country);
      if (matchingEntries.length === 0) continue;

      applyStatsToEntries(matchingEntries, hist);
      if (!hist.isTopWinning && !hist.isMostLosing) {
        continue;
      }

      const unassignedMatches = matchingEntries.filter(
        (entry) => !entry.isTopWinning && !entry.isMostLosing
      );
      let primaryEntry: LeagueOptionDTO | undefined =
        unassignedMatches.find(
          (entry) => entry.code.toLowerCase() === (hist.code || '').toLowerCase()
        ) || unassignedMatches[0];

      if (!primaryEntry && !isSimulationLeague(hist.code, hist.name, hist.country)) {
        primaryEntry = {
          code: hist.code || hist.name,
          name: hist.name,
          country: hist.country || 'Global',
          historyWon: hist.won,
          historyLost: hist.lost,
          historyVoid: hist.voidCount,
          historySettled: hist.settled,
          historyWinRate: hist.winRate,
          historyLossRate: hist.lossRate,
        };
        catalogList.push(primaryEntry);
        addCatalogToBuckets(primaryEntry);
      }

      if (primaryEntry) {
        assignRankToEntry(primaryEntry, hist);
      }
    }

    const sorted: LeagueOptionDTO[] = catalogList.sort((a, b) => {
      const scoreA = getLeaguePopularityScore(a.code, a.name, a.country ? `${a.country}: ${a.name}` : a.name);
      const scoreB = getLeaguePopularityScore(b.code, b.name, b.country ? `${b.country}: ${b.name}` : b.name);
      if (scoreA !== scoreB) return scoreB - scoreA;
      return a.name.localeCompare(b.name);
    });

    const jsonPayload = JSON.stringify({
      success: true,
      count: sorted.length,
      leagues: sorted,
    });
    const etag = makeEtag(jsonPayload);

    this.leaguesCatalogCache = {
      jsonPayload,
      etag,
      timestamp: Date.now(),
    };

    return { jsonPayload, etag };
  }

  /**
   * Returns merged catalog of all synced and discovered leagues for the Standings page,
   * prioritized by table availability and league popularity, with ETag caching.
   */
  public async getStandingsCatalog(): Promise<{ jsonPayload: string; etag: string }> {
    const sqliteActive = isSqliteEnabled();
    if (!sqliteActive) {
      this.standingsCatalogCache = null;
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        count: 0,
        syncedCount: 0,
        leagues: [],
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }
    if (this.standingsCatalogCache) {
      return {
        jsonPayload: this.standingsCatalogCache.jsonPayload,
        etag: this.standingsCatalogCache.etag,
      };
    }

    await db.init();
    const summaries = db.getAllLeagueStandingsSummaries();
    const discovered = db.getDiscoveredTournamentsFromDb();

    const items: StandingsCatalogItem[] = [];
    const byUrl = new Map<string, StandingsCatalogItem>();
    const byAlias = new Map<string, StandingsCatalogItem>();

    const cleanDisplayName = (rawName: string, country: string): string => {
      const trimmed = (rawName || '').trim();
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const prefix = trimmed.slice(0, colonIdx).trim();
        const suffix = trimmed.slice(colonIdx + 1).trim();
        if (suffix && (!country || country === 'International' || prefix.toLowerCase() === country.toLowerCase())) {
          return suffix;
        }
      }
      return trimmed || rawName;
    };

    const findExisting = (code: string, name: string, country: string, leagueUrl?: string): StandingsCatalogItem | undefined => {
      if (leagueUrl && byUrl.has(leagueUrl)) return byUrl.get(leagueUrl);
      const codeKey = cleanStr(code);
      if (codeKey && byAlias.has(codeKey)) return byAlias.get(codeKey);

      for (const alias of getLeagueAliases(code)) {
        const a = cleanStr(alias);
        if (a && byAlias.has(a)) return byAlias.get(a);
      }

      const fullSlug = cleanStr(`${country}_${name}`);
      if (fullSlug && byAlias.has(fullSlug)) return byAlias.get(fullSlug);

      return undefined;
    };

    const registerItem = (item: StandingsCatalogItem) => {
      items.push(item);
      if (item.leagueUrl) byUrl.set(item.leagueUrl, item);
      const codeKey = cleanStr(item.code);
      if (codeKey) byAlias.set(codeKey, item);
      const fullSlug = cleanStr(`${item.country}_${item.name}`);
      if (fullSlug) byAlias.set(fullSlug, item);
      for (const alias of getLeagueAliases(item.code)) {
        const a = cleanStr(alias);
        if (a && !byAlias.has(a)) byAlias.set(a, item);
      }
    };

    if (isScrapingEnabled() && !melbetOddsService.hasActiveMelbetLeaguesLoaded()) {
      void melbetOddsService
        .getActiveMelbetLeagues()
        .then((list) => {
          if (list && list.length > 0) {
            this.leaguesCatalogCache = null;
            this.standingsCatalogCache = null;
          }
        })
        .catch(() => {});
    }
    const melbetLoaded = melbetOddsService.hasActiveMelbetLeaguesLoaded();

    if (melbetLoaded) {
      // 0. Seed strictly from the canonical Melbet league list
      for (const ml of melbetOddsService.getCachedMelbetLeagues()) {
        const country = (ml.country || 'International').trim();
        const name = cleanDisplayName(ml.name, country);
        if (
          isSimulationLeague(ml.code, name, country) ||
          isHardExcludedMatch(ml.code, name, country, undefined, ml.rawTitle)
        ) {
          continue;
        }
        const existing = findExisting(ml.code, name, country);
        if (existing) continue;

        registerItem({
          code: ml.code,
          name,
          country,
          hasStandings: false,
          teamCount: 0,
          groupCount: 0,
          popularityScore: getLeaguePopularityScore(ml.code, name, `${country}: ${name}`),
        });
      }
    }

    // 1. Attach synced standings stored in league_standings (enrich-only when Melbet list is loaded)
    for (const s of summaries) {
      const country = (s.country || 'International').trim();
      const name = cleanDisplayName(s.leagueName, country);
      if (
        isSimulationLeague(s.leagueCode, name, country, s.leagueUrl) ||
        isHardExcludedMatch(s.leagueCode, name, country, s.leagueUrl) ||
        (melbetLoaded && !melbetOddsService.isLeagueOnMelbet(s.leagueCode, name, country))
      ) {
        continue;
      }
      const existing = findExisting(s.leagueCode, name, country, s.leagueUrl);
      if (existing) {
        if (!existing.hasStandings && s.teamCount > 0) {
          existing.hasStandings = true;
          existing.teamCount = s.teamCount;
          existing.groupCount = s.groupCount;
          existing.updatedAt = s.updatedAt;
        }
        if (!existing.leagueUrl && s.leagueUrl) {
          existing.leagueUrl = s.leagueUrl;
          byUrl.set(s.leagueUrl, existing);
        }
        continue;
      }
      if (melbetLoaded) continue;

      const item: StandingsCatalogItem = {
        code: s.leagueCode,
        name,
        country,
        leagueUrl: s.leagueUrl,
        hasStandings: s.teamCount > 0,
        teamCount: s.teamCount,
        groupCount: s.groupCount,
        updatedAt: s.updatedAt || undefined,
        popularityScore: getLeaguePopularityScore(s.leagueCode, name, `${country}: ${name}`),
      };
      registerItem(item);
    }

    // 2. Attach discovered league URLs from Flashscore raw daily feeds & upcoming_fixtures
    for (const d of discovered) {
      const country = (d.country || 'International').trim();
      const name = cleanDisplayName(d.tournament, country);
      const fallbackCode = cleanStr(`${country}_${name}`) || cleanStr(name);
      const code = (d.leagueCode || fallbackCode).toLowerCase();
      if (
        isSimulationLeague(code, name, country, d.leagueUrl, d.tournament) ||
        isHardExcludedMatch(code, name, country, d.leagueUrl, d.tournament) ||
        (melbetLoaded && !melbetOddsService.isLeagueOnMelbet(code, name, country, d.tournament))
      ) {
        continue;
      }
      const existing = findExisting(code, name, country, d.leagueUrl);
      if (existing) {
        if (!existing.leagueUrl && d.leagueUrl) {
          existing.leagueUrl = d.leagueUrl;
          byUrl.set(d.leagueUrl, existing);
        }
        continue;
      }
      if (melbetLoaded) continue;

      registerItem({
        code,
        name,
        country,
        leagueUrl: d.leagueUrl,
        hasStandings: false,
        teamCount: 0,
        groupCount: 0,
        popularityScore: getLeaguePopularityScore(code, name, `${country}: ${name}`),
      });
    }

    // 3. Cold-start fallback only when Melbet league list is not yet loaded
    if (!melbetLoaded) {
      for (const l of getCanonicalLeagues()) {
        const country = (l.country || 'International').trim();
        const name = cleanDisplayName(l.name, country);
        if (
          isSimulationLeague(l.code, name, country) ||
          isHardExcludedMatch(l.code, name, country)
        ) {
          continue;
        }
        const existing = findExisting(l.code, name, country);
        if (existing) continue;

        registerItem({
          code: l.code.toLowerCase(),
          name,
          country,
          hasStandings: false,
          teamCount: 0,
          groupCount: 0,
          popularityScore: getLeaguePopularityScore(l.code, name, `${country}: ${name}`),
        });
      }
    }

    items.sort((a, b) => {
      if (a.hasStandings !== b.hasStandings) return a.hasStandings ? -1 : 1;
      if (a.popularityScore !== b.popularityScore) return b.popularityScore - a.popularityScore;
      const cCmp = a.country.localeCompare(b.country);
      if (cCmp !== 0) return cCmp;
      return a.name.localeCompare(b.name);
    });

    const syncedCount = items.filter((i) => i.hasStandings).length;
    const jsonPayload = JSON.stringify({
      success: true,
      count: items.length,
      syncedCount,
      leagues: items,
    });
    const etag = makeEtag(jsonPayload);

    if (sqliteActive) {
      this.standingsCatalogCache = {
        jsonPayload,
        etag,
        timestamp: Date.now(),
      };
    }

    return { jsonPayload, etag };
  }

  /**
   * Returns fast auto-suggest team matches across all indexed upcoming/live fixtures
   * and falls back to historical teams when fewer than `limit` teams match.
   */
  public async suggestTeams(
    query: string,
    limit = 8
  ): Promise<{ jsonPayload: string; etag: string }> {
    const safeLimit = Math.max(1, Math.min(20, Number.isFinite(limit) ? limit : 8));
    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        teams: [],
      });
      return { jsonPayload, etag: makeEtag(jsonPayload) };
    }

    await this.ensureIndexReady(false);
    const liveData = await this.getCachedLiveScores(false);

    const liveScoreMap = new Map<string, LiveScore>();
    const liveScoreByPair = new Map<string, LiveScore>();
    for (const ls of liveData.scores || []) {
      if (ls.fixtureId) {
        const clean = cleanFixtureId(ls.fixtureId);
        liveScoreMap.set(ls.fixtureId, ls);
        if (clean) liveScoreMap.set(clean, ls);
      }
      const lsComp: CompetitionContext = { div: ls.league, leagueName: ls.leagueName };
      const h = normTeamKey(ls.homeTeam, lsComp);
      const a = normTeamKey(ls.awayTeam, lsComp);
      if (h && a && !liveScoreByPair.has(`${h}__${a}`)) {
        liveScoreByPair.set(`${h}__${a}`, ls);
      }
    }

    const q = (query || '').trim().toLowerCase();

    interface TeamAcc {
      name: string;
      badge?: string;
      leagueCode?: string;
      leagueName?: string;
      matchCount: number;
      liveCount: number;
      upcomingCount: number;
      historyCount: number;
      score: number;
      bestPopularity: number;
      bestNextSortKey: number;
      nextMatch?: {
        fixtureId: string;
        opponent: string;
        isHome: boolean;
        leagueName: string;
        matchDate: string;
        kickOffTime: string;
        status: Fixture['status'];
        score?: { home: number; away: number };
        minute?: number;
      };
    }

    const computeMatchRank = (teamNameLower: string): number => {
      if (!q) return 10;
      if (teamNameLower === q) return 1000;
      if (teamNameLower.startsWith(q)) return 500;
      const words = teamNameLower.split(/[\s\-/.]+/);
      if (words.some((w) => w.startsWith(q))) return 320;
      if (teamNameLower.includes(q)) return 140;
      return 0;
    };

    const byTeamKey = new Map<string, TeamAcc>();

    for (const rec of this.records) {
      const f = rec.slimFixture;
      if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
        continue;
      }

      const fComp: CompetitionContext = { div: f.league, leagueName: f.leagueName, stage: f.stage };
      const pairKey = `${normTeamKey(f.homeTeam, fComp)}__${normTeamKey(f.awayTeam, fComp)}`;
      const liveScore = liveScoreMap.get(f.id) || liveScoreMap.get(rec.cleanId) || liveScoreByPair.get(pairKey);
      const isLive = Boolean(
        rec.isLiveInDb ||
          liveData.liveIdSet.has(rec.cleanId) ||
          liveData.liveIdSet.has(f.id) ||
          (liveScore && liveScore.status !== 'FINISHED')
      );
      const effectiveStatus: Fixture['status'] = liveScore
        ? liveScore.status === 'FINISHED'
          ? 'FINISHED'
          : 'LIVE'
        : f.status;
      const isFinishedOrStarted =
        !isLive &&
        (effectiveStatus === 'FINISHED' ||
          effectiveStatus === 'CANCELLED' ||
          effectiveStatus === 'POSTPONED' ||
          isMatchStarted(f));
      if (isFinishedOrStarted) {
        continue;
      }

      const pop = f.popularityScore || 0;
      const sides: Array<{
        name: string;
        badge?: string;
        opponent: string;
        isHome: boolean;
      }> = [
        { name: f.homeTeam, badge: f.homeBadge, opponent: f.awayTeam, isHome: true },
        { name: f.awayTeam, badge: f.awayBadge, opponent: f.homeTeam, isHome: false },
      ];

      for (const side of sides) {
        const cleanName = (side.name || '').trim();
        if (!cleanName) continue;
        const lower = cleanName.toLowerCase();
        const textRank = computeMatchRank(lower);
        if (q && textRank === 0) continue;

        const matchScore = textRank + (isLive ? 140 : 0) + Math.min(90, Math.round(pop / 10));
        const sortTimeKey = isLive ? -1 : rec.sortableDateTime || Number.MAX_SAFE_INTEGER;

        const existing = byTeamKey.get(lower);
        const nextMatchCandidate = {
          fixtureId: f.id,
          opponent: side.opponent,
          isHome: side.isHome,
          leagueName: f.leagueName || f.league || '',
          matchDate: f.matchDate,
          kickOffTime: liveScore
            ? liveScore.status === 'FINISHED'
              ? 'FT'
              : liveScore.minute
              ? `${liveScore.minute}'`
              : 'Live'
            : f.kickOffTime,
          status: effectiveStatus,
          score: liveScore ? { home: liveScore.homeScore, away: liveScore.awayScore } : f.score,
          minute: liveScore?.minute ?? f.minute,
        };

        if (!existing) {
          byTeamKey.set(lower, {
            name: cleanName,
            badge: side.badge || undefined,
            leagueCode: f.league,
            leagueName: f.leagueName || f.league,
            matchCount: 1,
            liveCount: isLive ? 1 : 0,
            upcomingCount: isLive ? 0 : 1,
            historyCount: 0,
            score: matchScore,
            bestPopularity: pop,
            bestNextSortKey: sortTimeKey,
            nextMatch: nextMatchCandidate,
          });
        } else {
          existing.matchCount += 1;
          if (isLive) existing.liveCount += 1;
          else existing.upcomingCount += 1;
          if (!existing.badge && side.badge) existing.badge = side.badge;
          if (pop > existing.bestPopularity) {
            existing.bestPopularity = pop;
            existing.leagueCode = f.league;
            existing.leagueName = f.leagueName || f.league;
          }
          if (matchScore > existing.score) {
            existing.score = matchScore;
          }
          if (sortTimeKey < existing.bestNextSortKey) {
            existing.bestNextSortKey = sortTimeKey;
            existing.nextMatch = nextMatchCandidate;
          }
        }
      }
    }

    if (q.length >= 2 && byTeamKey.size < safeLimit) {
      const historical = db.searchHistoricalTeams(q, safeLimit * 2);
      for (const h of historical) {
        const lower = h.name.trim().toLowerCase();
        if (byTeamKey.has(lower)) {
          const existing = byTeamKey.get(lower)!;
          existing.historyCount += h.count;
          continue;
        }
        const textRank = computeMatchRank(lower);
        if (textRank === 0) continue;
        byTeamKey.set(lower, {
          name: h.name,
          leagueCode: h.leagueCode,
          leagueName: h.leagueName,
          matchCount: h.count,
          liveCount: 0,
          upcomingCount: 0,
          historyCount: h.count,
          score: textRank - 40,
          bestPopularity: 0,
          bestNextSortKey: Number.MAX_SAFE_INTEGER,
        });
      }
    }

    const teams = Array.from(byTeamKey.values())
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.liveCount !== a.liveCount) return b.liveCount - a.liveCount;
        if (b.matchCount !== a.matchCount) return b.matchCount - a.matchCount;
        return a.name.localeCompare(b.name);
      })
      .slice(0, safeLimit)
      .map((t) => ({
        name: t.name,
        badge: t.badge,
        leagueCode: t.leagueCode,
        leagueName: t.leagueName,
        matchCount: t.matchCount,
        liveCount: t.liveCount,
        upcomingCount: t.upcomingCount,
        historyCount: t.historyCount,
        nextMatch: t.nextMatch,
      }));

    const jsonPayload = JSON.stringify({
      success: true,
      teams,
    });
    return {
      jsonPayload,
      etag: makeEtag(jsonPayload),
    };
  }
}

export const fixturesWorkerService = new FixturesWorkerService();
registerDbMutationListener((domain) => fixturesWorkerService.invalidate(domain));
