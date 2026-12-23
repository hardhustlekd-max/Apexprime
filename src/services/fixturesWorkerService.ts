import crypto from 'crypto';
import { db } from '../core/db.js';
import { LeagueModelAccuracyRecord, predictionsDb } from '../core/predictionsDb.js';
import { createEmptyFeaturedEvaluationSummary, featuredTipsDb } from '../core/featuredTipsDb.js';
import { leaguePerformanceDb } from '../core/leaguePerformanceDb.js';
import { createEmptyValueEdgeSummary, valueEdgeDb } from '../core/valueEdgeDb.js';
import { DbMutationDomain, getSqliteGateState, isSqliteEnabled, registerDbMutationListener } from '../core/sqliteClient.js';
import { getScrapingGateState, isScrapingEnabled } from '../core/scrapingGate.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import {
  cleanFixtureId,
  DEFAULT_ENGINE_SETTINGS,
  FavoriteLeagueEntry,
  FeaturedAccumulatorGroupDTO,
  FeaturedGateFunnel,
  FeaturedMarketTier,
  FeaturedSlateDiagnostics,
  FeaturedTipComboOptionDTO,
  FeaturedTipDTO,
  FeaturedTipLegRecord,
  FeaturedTipsResponse,
  Fixture,
  LeagueGroupDTO,
  LeagueOptionDTO,
  MarketOption,
  ScrapedMarketOdds,
  StandingsCatalogItem,
} from '../core/types.js';
import {
  ADVERSE_STEAM_REJECT_THRESHOLD,
  buildFeaturedAccumulators,
  buildSpecsForProbabilityFilter,
  classifyFeaturedMarketTier,
  computeConservativeEffectiveProb,
  FeaturedCandidateFixture,
  matchesMinLegOddsConstraint,
  PRECISION_MAX_CONSENSUS_GAP,
  PRECISION_MAX_MELBET_ODD,
  PRECISION_MIN_COMPLETENESS_SCORE,
  PRECISION_TARGET_SLIP_PROB,
  QualifiedMarketPick,
  resolveDeviggedMarketProb,
  resolveFeaturedDayRangePreset,
  resolveFeaturedMinOddsPreset,
  resolveFeaturedProbFilterPreset,
  VALUE_MAX_CONSENSUS_GAP_LOWER,
  VALUE_MAX_CONSENSUS_GAP_UPPER,
  VALUE_PRECISION_DEFAULT_MIN_EV,
  VALUE_PRECISION_TIER_A_MIN_PROB,
  VALUE_PRECISION_TIER_B_MIN_PROB,
} from '../core/featuredAccumulatorBuilder.js';
import {
  applyMarketCalibration,
  classifyFeaturedLeagueTier,
  evaluateFeaturedLeagueEligibility,
  getEmpiricalMarketCalibration,
  passesFeaturedDataQualityGate,
} from '../core/featuredCalibration.js';
import { ApexEngine } from '../core/poisson.js';
import { computeTeamFormTrend } from '../core/formTrend.js';
import { getFixtureKickoffMs, getFixtureUtcDate, getUtcDateStr, isMatchStarted, matchesResolvedDateFilter, normalizeDateStr, resolveDateFilter } from '../core/dateUtils.js';
import { cleanStr, getLeagueAliases, isExcludedLeague, isSimulationLeague, matchesLeague } from '../core/leagueMapper.js';
import {
  CompetitionContext,
  foldLatinAccents,
  getTeamJoinKey,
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
  rankTopWinningLeagues,
  TopWinningLeagueInput,
  TopWinningLeagueRef,
  TopWinningLeagueStat,
} from '../core/topWinningLeagues.js';
import { GLOBAL_LEAGUES_DATASET } from '../core/globalLeaguesDataset.js';
import { isKnownVolatileLeague } from '../core/volatileLeagues.js';
import {
  getFixtureSortableDateTime,
  getLeaguePopularityScore,
  sortFixturesByPopularityInPlace,
} from '../core/leaguePriority.js';
import {
  extractMelbetOddFromScraped,
  getHistoryMarketCategory,
  hasMinOddsFloorViolation,
  isDisallowedMarketKey,
  normalizeMarketKey,
  parseUpcomingMarketFilter,
} from '../core/marketEvaluator.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { DEFAULT_POPULAR_MARKET_KEYS } from '../core/marketActivity.js';
import { flashscoreScraperService } from './flashscoreScraperService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { LiveScore } from '../providers/types.js';

import {
  buildGroupsForFixtures,
  buildSlimFixture,
  CachedSerializedResponse,
  computePrecomputedFields,
  extractMelbetOddsServer,
  format1,
  getFeaturedMarketCategory,
  getShortMarketLabel,
  getTipProbForSort,
  makeEtag,
  mapMarketToPickType,
  MarketFilterOption,
  normTeamKey,
  resolveMarketPickForMarkets,
  round1,
  satisfiesOddsStandard,
  SortByOption,
  sortFixturesForQuery,
  WORKER_TRIVIAL_EXTREME_KEYS,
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

    let totalBytes = entryBytes;
    for (const entry of map.values()) {
      totalBytes += entry.jsonPayload.length * 2;
    }

    while (map.size > 0 && (map.size >= maxSize || totalBytes > this.RESPONSE_CACHE_MAX_BYTES)) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = map.get(oldestKey);
      if (oldestVal) {
        totalBytes -= oldestVal.jsonPayload.length * 2;
      }
      map.delete(oldestKey);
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
      return;
    }

    if (domain === 'odds') {
      this.indexBuiltAt = 0;
      this.indexVersion++;
      this.queryCache.clear();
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
    if (!isSqliteEnabled()) {
      this.records = [];
      this.byCleanId.clear();
      this.byTeamPair.clear();
    }
    this.queryCache.clear();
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
    this.historyQueryCache.clear();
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
        const oddsMap = db.getActiveMatchOddsCache();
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
          for (const f of upcomingList) {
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
      this.liveScoresPromise = flashscoreScraperService
        .getLiveScores()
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

    const excludeVolatile = db.getSettings()?.excludeVolatileLeagues !== false;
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
      excludeVolatile,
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
      if ((!checkLeague || isExcludeLosingFilter) && excludeVolatile && (isKnownVolatileLeague(f.league) || isKnownVolatileLeague(f.leagueName))) {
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

    this.lruSet(
      this.queryCache,
      cacheKey,
      {
        jsonPayload,
        etag,
        timestamp: Date.now(),
        resolvedDateFilter,
        count: totalCount,
      },
      this.QUERY_CACHE_MAX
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

    const excludeVolatile = db.getSettings()?.excludeVolatileLeagues !== false;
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
      excludeVolatile,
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
      if ((league === 'ALL' || isExcludeLosingFilter) && excludeVolatile && (isKnownVolatileLeague(f.league) || isKnownVolatileLeague(f.leagueName))) continue;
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
   * Computes precision (>= 90% combined slip target) featured tips backed by real Melbet odds
   * strictly across proven winning leagues with high data completeness and Tier A/B anchor markets.
   * Enforces asymmetric per-market empirical calibration shrinkage and bookmaker consensus agreement.
   * Never lowers thresholds on thin slates — reports exact gateFunnel rejection counts honestly.
   */
  public async getFeaturedHighConfidenceTips(
    forceRefresh = false,
    probRange?: string,
    minOdds?: string,
    dayRange?: string
  ): Promise<{ jsonPayload: string; etag: string }> {
    const preset = resolveFeaturedProbFilterPreset(probRange);
    const oddsPreset = resolveFeaturedMinOddsPreset(minOdds);
    const dayPreset = resolveFeaturedDayRangePreset(dayRange);
    const isValuePrecision = preset.key === 'VALUE_PRECISION_70_80';
    const isStrict90 = preset.key === 'PRECISION_90';
    const isDefaultPrecision = preset.isDefaultPrecision;
    const isDefaultQuery = isDefaultPrecision && oddsPreset.isDefault && dayPreset.isDefault;
    const cacheKey = `${preset.key}::${oddsPreset.key}::${dayPreset.key}`;
    const activeSpecs = buildSpecsForProbabilityFilter(preset.key, oddsPreset.key);
    const MIN_TIER_A_PROB = isValuePrecision
      ? VALUE_PRECISION_TIER_A_MIN_PROB
      : isStrict90
      ? 0.85
      : preset.minProb;
    const MIN_TIER_B_PROB = isValuePrecision
      ? VALUE_PRECISION_TIER_B_MIN_PROB
      : isStrict90
      ? 0.90
      : preset.minProb;
    const MAX_TIER_PROB = isDefaultPrecision || isStrict90 ? 0.995 : (preset.maxProb ?? 0.995);
    const MAX_FEATURED_PROB = 0.995;
    const MIN_MELBET_ODD = Number((oddsPreset.exclusive ? oddsPreset.minOdds + 0.01 : oddsPreset.minOdds).toFixed(2));
    const baseMaxOdd = isValuePrecision
      ? 2.80
      : isStrict90
      ? PRECISION_MAX_MELBET_ODD
      : Math.max(PRECISION_MAX_MELBET_ODD, preset.minProb < 0.75 ? 4.50 : 3.20);
    const MAX_MELBET_ODD = Math.max(baseMaxOdd, oddsPreset.minOdds >= 1.30 ? 3.50 : baseMaxOdd);
    const MAX_CONSENSUS_GAP_UPPER = isValuePrecision
      ? VALUE_MAX_CONSENSUS_GAP_UPPER
      : isStrict90
      ? PRECISION_MAX_CONSENSUS_GAP
      : 0.08;
    const MIN_CONSENSUS_GAP_LOWER = isValuePrecision
      ? VALUE_MAX_CONSENSUS_GAP_LOWER
      : isStrict90
      ? -0.10
      : -0.12;
    const activeRegime = isValuePrecision
      ? 'VALUE_PRECISION'
      : isStrict90
      ? 'PRECISION_90'
      : 'LEGACY';
    const todayStr = getUtcDateStr(0);

    const emptyFunnel = (): FeaturedGateFunnel => ({
      evaluatedCount: 0,
      rejectedDataQuality: 0,
      rejectedUnprovenLeague: 0,
      rejectedMarketTier: 0,
      rejectedProbFloor: 0,
      rejectedConsensusGap: 0,
      rejectedOddsUnavailable: 0,
      rejectedNegativeEv: 0,
      rejectedAdverseSteam: 0,
      rejectedCorrelationReuse: 0,
      passedCount: 0,
    });

    if (!isSqliteEnabled()) {
      const jsonPayload = JSON.stringify({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        evOnly: false,
        regime: activeRegime,
        batchDate: todayStr,
        dayRange: dayPreset.key,
        dayRangeLabel: dayPreset.label,
        count: 0,
        totalOdds: 1.0,
        tips: [],
        accumulators: [],
        slateDiagnostics: {
          batchDate: todayStr,
          dayRange: dayPreset.key,
          dayRangeLabel: dayPreset.label,
          regime: activeRegime,
          targetSlipProbability: isStrict90 ? PRECISION_TARGET_SLIP_PROB : preset.minProb,
          minProbabilityRequired: MIN_TIER_A_PROB,
          minGroupOddsRequired: MIN_MELBET_ODD,
          totalUpcomingWithMelbetOdds: 0,
          qualifiedFixtureCount: 0,
          maxAchievableCombinedOdds: 1.0,
          isThinSlate: true,
          thinSlateMessage: 'Database is paused. Resume SQLite to evaluate accumulators.',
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

    const cachedEntry = isDefaultQuery
      ? this.featuredTipsCache
      : this.featuredTipsByRangeCache.get(cacheKey) || null;
    if (cachedEntry && !forceRefresh && Date.now() - cachedEntry.timestamp < 30_000) {
      return {
        jsonPayload: cachedEntry.jsonPayload,
        etag: cachedEntry.etag,
      };
    }

    const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const minEvBase = settings.minEvBase ?? 0.03;
    const kellyBase = settings.kellyBaseFraction ?? 0.25;
    const calibrationSnapshot = getEmpiricalMarketCalibration(forceRefresh);

    const leagueAccMap = predictionsDb.getLeagueModelAccuracies();
    const persistedLeaguePerf = leaguePerformanceDb.getPersistedRankings(true);
    const perfByExactKey = new Map<string, (typeof persistedLeaguePerf)[number]>();
    for (const p of persistedLeaguePerf) {
      if (p.leagueCode) perfByExactKey.set(cleanStr(p.leagueCode), p);
      if (p.leagueName) perfByExactKey.set(cleanStr(p.leagueName), p);
    }
    const lookupLeaguePerformance = (league?: string, leagueName?: string) => {
      const k1 = cleanStr(leagueName || '');
      const k2 = cleanStr(league || '');
      if (k1 && perfByExactKey.has(k1)) return perfByExactKey.get(k1)!;
      if (k2 && perfByExactKey.has(k2)) return perfByExactKey.get(k2)!;
      return (
        persistedLeaguePerf.find((p) =>
          isFavoriteLeagueMatch(
            { code: p.leagueCode || p.leagueName, name: p.leagueName, country: p.country },
            league,
            leagueName
          )
        ) || null
      );
    };
    const lookupLeagueAccuracy = (league?: string, leagueName?: string): LeagueModelAccuracyRecord | null => {
      const keys = [
        cleanStr(leagueName || ''),
        cleanStr(league || ''),
        (leagueName || '').trim().toLowerCase(),
        (league || '').trim().toLowerCase(),
      ];
      for (const k of keys) {
        if (k && leagueAccMap.has(k)) {
          return leagueAccMap.get(k)!;
        }
      }
      return null;
    };

    const resolvePickSteamDelta = (
      marketKey: MarketOption['key'],
      odds?: ScrapedMarketOdds
    ): number | undefined => {
      if (!odds) return undefined;
      const sh = odds.steamDeltaHome;
      const so = odds.steamDeltaOver25;
      if (
        marketKey === 'HOME_WIN' ||
        marketKey === 'DOUBLE_CHANCE_1X' ||
        marketKey === 'AWAY_UNDER_25'
      ) {
        return sh;
      }
      if (
        marketKey === 'AWAY_WIN' ||
        marketKey === 'DOUBLE_CHANCE_X2' ||
        marketKey === 'HOME_UNDER_25'
      ) {
        return sh !== undefined ? Number((-sh).toFixed(4)) : undefined;
      }
      if (marketKey === 'UNDER_35') {
        return so !== undefined ? Number((-so).toFixed(4)) : undefined;
      }
      if (marketKey === 'OVER_15') {
        return so;
      }
      return undefined;
    };

    interface CandidateTipEntry {
      record: WorkerIndexedRecord;
      market: MarketOption;
      odds: number;
      evEdge: number;
      fairOdds: number;
      impliedProb: number;
      deviggedMarketProb: number;
      rawModelProb: number;
      overround: number;
      effectiveProb: number;
      calibratedProb: number;
      consensusGap: number;
      marketTier: FeaturedMarketTier;
      completenessScore?: number;
      kellyStakeFraction: number;
      minEvRequired: number;
      kellyScale: number;
      compositeScore: number;
      steamDelta?: number;
      qualifiedPicks: QualifiedMarketPick[];
      leagueAccuracy?: number;
      leagueSettledMatches?: number;
      leagueWonMatches?: number;
      isTopWinningLeague: boolean;
      topWinningRank?: number;
      isMostLosingLeague?: boolean;
      mostLosingRank?: number;
      leagueWinRate?: number;
      leagueLossRate?: number;
    }

    const collectStrictCandidates = (
      dateFilter: ReturnType<typeof resolveDateFilter>
    ): {
      entries: CandidateTipEntry[];
      totalUpcomingWithMelbetOdds: number;
      gateFunnel: FeaturedGateFunnel;
    } => {
      const entries: CandidateTipEntry[] = [];
      let totalUpcomingWithMelbetOdds = 0;
      const gateFunnel = emptyFunnel();

      for (const rec of this.records) {
        const f = rec.slimFixture;
        const isSim = isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam);
        if (isSim) continue;
        if (rec.isLiveInDb || isMatchStarted(f)) continue;
        if (!matchesResolvedDateFilter(f, dateFilter)) continue;
        if (!rec.marketOdds || rec.marketOdds.provider !== 'MELBET') continue;

        totalUpcomingWithMelbetOdds++;
        gateFunnel.evaluatedCount++;

        const mlTier = f.mostLikelyOutcome?.convictionTier || f.prediction?.mostLikelyOutcome?.convictionTier;
        const rawVL = f.prediction?.volatilityContext?.volatilityCoefficient ?? 1.0;

        // Stage 1: Permanent data quality, conviction, and volatility gate (ALWAYS ON across all ranges)
        if (
          !passesFeaturedDataQualityGate({
            hasPrediction: Boolean(f.hasPrediction),
            marketsCount: rec.fullMarkets?.length ?? 0,
            convictionTier: mlTier,
            volatilityCoefficient: rawVL,
            completenessScore: f.completenessScore,
            minCompleteness: PRECISION_MIN_COMPLETENESS_SCORE,
          })
        ) {
          gateFunnel.rejectedDataQuality++;
          continue;
        }

        // Stage 2: League safety gate (strict proven winning leagues in VALUE_PRECISION / PRECISION_90; sim/volatile/most-losing ALWAYS excluded)
        const perfStat = lookupLeaguePerformance(f.league, f.leagueName);
        const accStat = lookupLeagueAccuracy(f.league, f.leagueName);
        const isMostLosingLeague = Boolean(perfStat?.isMostLosing);
        const isVolatileLeague =
          isKnownVolatileLeague(f.leagueName) || isKnownVolatileLeague(f.league);
        const leagueTier = isValuePrecision
          ? classifyFeaturedLeagueTier({
              isSimulation: isSim,
              isVolatile: isVolatileLeague,
              isMostLosing: isMostLosingLeague,
              perfSettled: perfStat?.settledCount,
              perfWinRate: perfStat?.winRate,
              perfIsTopWinning: perfStat?.isTopWinning,
              accSettled: accStat?.settled,
              accRate: accStat?.accuracy,
            })
          : isStrict90
          ? evaluateFeaturedLeagueEligibility({
              isSimulation: isSim,
              isMostLosing: isMostLosingLeague || isVolatileLeague,
              perfSettled: perfStat?.settledCount,
              perfWinRate: perfStat?.winRate,
              perfIsTopWinning: perfStat?.isTopWinning,
              accSettled: accStat?.settled,
              accRate: accStat?.accuracy,
            })
            ? 'PROVEN'
            : 'REJECTED'
          : !isSim && !isMostLosingLeague && !isVolatileLeague
          ? 'PROVEN'
          : 'REJECTED';

        if (leagueTier === 'REJECTED') {
          gateFunnel.rejectedUnprovenLeague++;
          continue;
        }
        const isProvenLeague = leagueTier === 'PROVEN';
        const isCleanUnproven = leagueTier === 'CLEAN_UNPROVEN';

        const vL = Math.max(0.75, Math.min(1.15, rawVL));
        const unprovenEvBuffer = isCleanUnproven ? 0.003 : 0;
        const minEvRequired = isValuePrecision
          ? Number((Math.max(VALUE_PRECISION_DEFAULT_MIN_EV, minEvBase * vL * 0.25) + unprovenEvBuffer).toFixed(4))
          : isStrict90
          ? Number(Math.max(0, minEvBase * vL * 0.5).toFixed(4))
          : 0;
        const kellyScale = Number((kellyBase / vL).toFixed(4));
        const predTotalXG =
          Number(f.prediction?.homeXG ?? 0) + Number(f.prediction?.awayXG ?? 0);
        const leagueAccuracy =
          accStat && accStat.settled > 0
            ? accStat.accuracy
            : perfStat && perfStat.settledCount > 0
            ? perfStat.winRate
            : undefined;
        const leagueSettledMatches =
          accStat && accStat.settled > 0
            ? accStat.settled
            : perfStat && perfStat.settledCount > 0
            ? perfStat.settledCount
            : undefined;
        const leagueWonMatches =
          accStat && accStat.settled > 0
            ? accStat.won
            : perfStat && perfStat.settledCount > 0
            ? perfStat.totalWon
            : undefined;
        const topWinningRank = perfStat?.topWinningRank;
        const mostLosingRank = perfStat?.mostLosingRank;
        const leagueWinRate = perfStat && perfStat.settledCount > 0 ? perfStat.winRate : undefined;
        const leagueLossRate = perfStat && perfStat.settledCount > 0 ? perfStat.lossRate : undefined;

        const fixtureQualifiedPicks: QualifiedMarketPick[] = [];
        let sawTierMarket = false;
        let sawCalibratedProbPass = false;
        let sawOddsAvailable = false;
        let sawConsensusPass = false;
        let sawSteamPass = false;
        let sawProbPass = false;
        let sawEvPass = false;

        for (const market of rec.fullMarkets!) {
          // Stage 3: Unified Tier A / B safe market allowlist (HOME_UNDER_15/AWAY_UNDER_15/OVER_25+ quarantined)
          if (isDisallowedMarketKey(market.key)) continue;
          const marketTier = classifyFeaturedMarketTier(market.key);
          if (!marketTier) continue;
          // Extra conservative goal guards on UNDER_35 and OVER_15 in VALUE_PRECISION
          if (isValuePrecision && market.key === 'UNDER_35' && predTotalXG > 2.35) continue;
          if (isValuePrecision && market.key === 'OVER_15' && predTotalXG < 2.15) continue;
          sawTierMarket = true;

          const rawModelProb = Number(market.probability ?? 0);
          if (!Number.isFinite(rawModelProb) || rawModelProb <= 0 || rawModelProb >= MAX_FEATURED_PROB) continue;

          // Full-band hierarchical empirical shrinkage calibration
          const calibratedProb = applyMarketCalibration(rawModelProb, market.key, calibrationSnapshot);
          const minTierProb = marketTier === 'A' ? MIN_TIER_A_PROB : MIN_TIER_B_PROB;
          if (calibratedProb < minTierProb) continue;
          sawCalibratedProbPass = true;

          const melbetOdd = extractMelbetOddsServer(market.key, rec.marketOdds);
          if (
            melbetOdd === null ||
            !matchesMinLegOddsConstraint(melbetOdd, oddsPreset.minOdds, oddsPreset.exclusive) ||
            melbetOdd > MAX_MELBET_ODD
          ) {
            continue;
          }
          sawOddsAvailable = true;

          // Stage 4: Power-devigged fair market probability (removes bookmaker vig bias)
          const devig = resolveDeviggedMarketProb(market.key, melbetOdd, rec.marketOdds);
          const impliedProb = devig.fairProb;
          const consensusGap = Number((calibratedProb - impliedProb).toFixed(4));
          if (consensusGap > MAX_CONSENSUS_GAP_UPPER || consensusGap < MIN_CONSENSUS_GAP_LOWER) continue;
          sawConsensusPass = true;

          // Stage 5: Permanent adverse steam guard (ALWAYS ON across all ranges)
          const steamDelta = resolvePickSteamDelta(market.key, rec.marketOdds);
          if (steamDelta !== undefined && steamDelta < ADVERSE_STEAM_REJECT_THRESHOLD) continue;
          sawSteamPass = true;

          // Stage 6: Vig-aware conservative effective probability blending calibrated model with vig-free market.
          // Scales weight modestly with market tier, data completeness, and proven league status so genuine
          // edges against 8-10% bookmaker overrounds remain honestly detectable without blindly trusting the model.
          let blendWeight = 0.55;
          if (isValuePrecision) {
            blendWeight = marketTier === 'A' ? 0.72 : 0.68;
            if ((f.completenessScore ?? 0) >= 0.90 && isProvenLeague) {
              blendWeight += 0.03;
            }
            if (isCleanUnproven) {
              blendWeight -= 0.05;
            }
            blendWeight = Math.max(0.60, Math.min(0.75, blendWeight));
          }
          const effectiveProb = computeConservativeEffectiveProb({
            calibratedProb,
            impliedProb,
            modelWeight: blendWeight,
          });
          if (effectiveProb < minTierProb) continue;
          if (!isDefaultPrecision && !isStrict90 && preset.maxProb !== undefined && effectiveProb > MAX_TIER_PROB) continue;
          sawProbPass = true;

          // Stage 7: Strict +EV gate against actual offered Melbet odds
          const evEdge = Number((effectiveProb * melbetOdd - 1).toFixed(4));
          const isPositiveEV = Number.isFinite(evEdge) && evEdge >= minEvRequired;
          if (isValuePrecision && !isPositiveEV) continue;
          if (isStrict90 && evEdge < 0) continue;
          sawEvPass = true;

          const b = melbetOdd - 1;
          const fullKelly = b > 0 ? Math.max(0, (effectiveProb * b - (1 - effectiveProb)) / b) : 0;
          const kellyStakeFraction = evEdge > 0 ? Number(Math.min(0.15, fullKelly * kellyScale).toFixed(4)) : 0;
          const fairOdds = Number(Math.max(1.01, Math.min(100, 1 / effectiveProb)).toFixed(2));

          // Risk-adjusted composite score prioritizing proven leagues, EV, calibration stability, and low volatility
          const tierBonus = marketTier === 'A' ? 10 : 0;
          const provenBonus = isProvenLeague ? 6 : -4;
          const calBonus =
            leagueAccuracy !== undefined && (leagueSettledMatches ?? 0) >= 10
              ? (leagueAccuracy - 65) * 0.35
              : 0;
          const steamBonus = steamDelta !== undefined && steamDelta > 0.01 ? 4 : 0;
          const clampedEv = Math.max(0, Math.min(0.12, evEdge));
          const compositeScore = Number(
            (
              50 +
              40 * (effectiveProb - 0.65) +
              180 * clampedEv +
              tierBonus +
              provenBonus +
              calBonus +
              steamBonus -
              30 * Math.abs(consensusGap) -
              15 * Math.max(0, vL - 1.0)
            ).toFixed(2)
          );

          const enrichedMarket: MarketOption = {
            ...market,
            probability: effectiveProb,
            marketOdds: melbetOdd,
            evEdge,
            minEvThreshold: minEvRequired,
            isPositiveEV,
            kellyStakeFraction,
          };

          fixtureQualifiedPicks.push({
            market: enrichedMarket,
            odds: melbetOdd,
            evEdge,
            fairOdds,
            impliedProb,
            deviggedMarketProb: devig.fairProb,
            rawModelProb: Number(rawModelProb.toFixed(4)),
            overround: devig.overround,
            kellyStakeFraction,
            compositeScore,
            steamDelta,
            effectiveProb,
            calibratedProb,
            consensusGap,
            marketTier,
          });
        }

        if (fixtureQualifiedPicks.length === 0) {
          if (!sawTierMarket) {
            gateFunnel.rejectedMarketTier++;
          } else if (!sawCalibratedProbPass) {
            gateFunnel.rejectedProbFloor++;
          } else if (!sawOddsAvailable) {
            gateFunnel.rejectedOddsUnavailable++;
          } else if (!sawConsensusPass) {
            gateFunnel.rejectedConsensusGap++;
          } else if (!sawSteamPass) {
            gateFunnel.rejectedAdverseSteam = (gateFunnel.rejectedAdverseSteam ?? 0) + 1;
          } else if (!sawProbPass) {
            gateFunnel.rejectedProbFloor++;
          } else if (!sawEvPass) {
            gateFunnel.rejectedNegativeEv = (gateFunnel.rejectedNegativeEv ?? 0) + 1;
          } else {
            gateFunnel.rejectedProbFloor++;
          }
          continue;
        }

        gateFunnel.passedCount++;

        fixtureQualifiedPicks.sort((a, b) => {
          if (isStrict90) {
            const effDiff = (b.effectiveProb ?? 0) - (a.effectiveProb ?? 0);
            if (Math.abs(effDiff) > 0.0005) return effDiff;
          } else {
            const compDiff = b.compositeScore - a.compositeScore;
            if (Math.abs(compDiff) > 0.01) return compDiff;
          }
          const tierDiff = (b.marketTier === 'A' ? 2 : 1) - (a.marketTier === 'A' ? 2 : 1);
          if (tierDiff !== 0) return tierDiff;
          return b.evEdge - a.evEdge;
        });

        const bestPick = fixtureQualifiedPicks[0];
        entries.push({
          record: rec,
          market: bestPick.market,
          odds: bestPick.odds,
          evEdge: bestPick.evEdge,
          fairOdds: bestPick.fairOdds,
          impliedProb: bestPick.impliedProb,
          deviggedMarketProb: bestPick.deviggedMarketProb ?? bestPick.impliedProb,
          rawModelProb: bestPick.rawModelProb ?? bestPick.market.probability,
          overround: bestPick.overround ?? 1.0,
          effectiveProb: bestPick.effectiveProb ?? bestPick.market.probability,
          calibratedProb: bestPick.calibratedProb ?? bestPick.market.probability,
          consensusGap: bestPick.consensusGap ?? 0,
          marketTier: bestPick.marketTier ?? 'A',
          completenessScore: f.completenessScore,
          kellyStakeFraction: bestPick.kellyStakeFraction,
          minEvRequired,
          kellyScale,
          compositeScore: bestPick.compositeScore,
          steamDelta: bestPick.steamDelta,
          qualifiedPicks: fixtureQualifiedPicks,
          leagueAccuracy,
          leagueSettledMatches,
          leagueWonMatches,
          isTopWinningLeague: isProvenLeague,
          topWinningRank,
          isMostLosingLeague: false,
          mostLosingRank,
          leagueWinRate,
          leagueLossRate,
        });
      }

      return { entries, totalUpcomingWithMelbetOdds, gateFunnel };
    };

    // Strictly constrain accumulator generation & legs to the selected day range (Today, 2, 3, 4, 5, or 7 Days)
    const dayRangeResolved = resolveDateFilter(dayPreset.key);
    const batchDate = todayStr;
    const {
      entries: primaryEntries,
      totalUpcomingWithMelbetOdds,
      gateFunnel,
    } = collectStrictCandidates(dayRangeResolved);

    const sortEntriesByQuality = (list: CandidateTipEntry[]) =>
      list.slice().sort((a, b) => {
        if (isStrict90) {
          const effDiff = b.effectiveProb - a.effectiveProb;
          if (Math.abs(effDiff) > 0.0005) return effDiff;
        } else {
          const compDiff = b.compositeScore - a.compositeScore;
          if (Math.abs(compDiff) > 0.01) return compDiff;
        }
        const tierDiff = (b.marketTier === 'A' ? 2 : 1) - (a.marketTier === 'A' ? 2 : 1);
        if (tierDiff !== 0) return tierDiff;
        return b.evEdge - a.evEdge;
      });

    const sortedPrimaryEntries = sortEntriesByQuality(primaryEntries);

    const toCandidateFixture = (entry: CandidateTipEntry): FeaturedCandidateFixture => ({
      fixture: entry.record.slimFixture,
      primaryPick: {
        market: entry.market,
        odds: entry.odds,
        evEdge: entry.evEdge,
        fairOdds: entry.fairOdds,
        impliedProb: entry.impliedProb,
        deviggedMarketProb: entry.deviggedMarketProb,
        rawModelProb: entry.rawModelProb,
        overround: entry.overround,
        kellyStakeFraction: entry.kellyStakeFraction,
        compositeScore: entry.compositeScore,
        steamDelta: entry.steamDelta,
        effectiveProb: entry.effectiveProb,
        calibratedProb: entry.calibratedProb,
        consensusGap: entry.consensusGap,
        marketTier: entry.marketTier,
      },
      qualifiedPicks: entry.qualifiedPicks,
      leagueAccuracy: entry.leagueAccuracy,
      leagueSettledMatches: entry.leagueSettledMatches,
      leagueWonMatches: entry.leagueWonMatches,
      isTopWinningLeague: entry.isTopWinningLeague,
      topWinningRank: entry.topWinningRank,
      isMostLosingLeague: false,
      mostLosingRank: entry.mostLosingRank,
      leagueWinRate: entry.leagueWinRate,
      leagueLossRate: entry.leagueLossRate,
      completenessScore: entry.completenessScore,
    });

    const rangePool = sortedPrimaryEntries.map(toCandidateFixture);

    const { accumulators, extraUsedCandidates } = buildFeaturedAccumulators({
      batchDate,
      primaryPool: rangePool,
      fullPool: rangePool,
      specs: activeSpecs,
    });

    const primaryIds = new Set(sortedPrimaryEntries.map((e) => cleanFixtureId(e.record.slimFixture.id)));
    const extraUsedIds = new Set(extraUsedCandidates.map((c) => cleanFixtureId(c.fixture.id)));
    const qualifyingEntries: CandidateTipEntry[] = [
      ...sortedPrimaryEntries,
      ...sortedPrimaryEntries.filter((e) => {
        const cid = cleanFixtureId(e.record.slimFixture.id);
        return !primaryIds.has(cid) && extraUsedIds.has(cid);
      }),
    ];

    let maxLeagueAccuracy = 0;
    for (const entry of qualifyingEntries) {
      if ((entry.leagueAccuracy ?? 0) > maxLeagueAccuracy) {
        maxLeagueAccuracy = entry.leagueAccuracy ?? 0;
      }
    }

    const tips: FeaturedTipDTO[] = qualifyingEntries.map((entry) => {
      const f = entry.record.slimFixture;
      const ml = f.mostLikelyOutcome || f.prediction?.mostLikelyOutcome;
      return {
        fixture: f,
        market: entry.market,
        odds: entry.odds,
        hasScrapedOdds: true,
        evEdge: entry.evEdge,
        fairOdds: entry.fairOdds,
        impliedProb: entry.impliedProb,
        deviggedMarketProb: entry.deviggedMarketProb,
        rawModelProb: entry.rawModelProb,
        overround: entry.overround,
        kellyStakeFraction: entry.kellyStakeFraction,
        minEvRequired: entry.minEvRequired,
        leagueAccuracy: entry.leagueAccuracy,
        leagueSettledMatches: entry.leagueSettledMatches,
        leagueWonMatches: entry.leagueWonMatches,
        isHighestAccuracyLeague:
          entry.leagueAccuracy !== undefined && maxLeagueAccuracy > 0 && entry.leagueAccuracy === maxLeagueAccuracy,
        isTopWinningLeague: entry.isTopWinningLeague,
        topWinningRank: entry.topWinningRank,
        isMostLosingLeague: false,
        mostLosingRank: entry.mostLosingRank,
        leagueWinRate: entry.leagueWinRate,
        leagueLossRate: entry.leagueLossRate,
        convictionTier: ml?.convictionTier,
        convictionScore: ml?.convictionScore,
        compositeScore: entry.compositeScore,
        tiers: [],
        effectiveProb: entry.effectiveProb,
        calibratedProb: entry.calibratedProb,
        consensusGap: entry.consensusGap,
        completenessScore: entry.completenessScore,
        marketTier: entry.marketTier,
        regime: activeRegime,
        ...(entry.steamDelta !== undefined ? { steamDelta: entry.steamDelta } : {}),
      };
    });

    // Safe alternative picks per fixture (never quarantined COMBO_* markets)
    const comboMarketsByFixture: Record<string, FeaturedTipComboOptionDTO[]> = {};
    for (const entry of qualifyingEntries) {
      const f = entry.record.slimFixture;
      if (!comboMarketsByFixture[f.id]) {
        comboMarketsByFixture[f.id] = entry.qualifiedPicks
          .slice(1, 7)
          .map((qp) => ({
            market: qp.market,
            odds: qp.odds,
            hasScrapedOdds: true,
            evEdge: qp.evEdge,
            fairOdds: qp.fairOdds,
            isPositiveEV: Boolean(qp.market.isPositiveEV),
            kellyStakeFraction: qp.kellyStakeFraction,
          }));
      }
    }

    const maxAchievableCombinedOdds =
      tips.length === 0
        ? 1.0
        : Number(
            tips
              .slice(0, 3)
              .reduce((acc, tip) => acc * tip.odds, 1.0)
              .toFixed(2)
          );

    // Annotate each qualifying FeaturedTipDTO with which available accumulator tiers include it
    for (const acc of accumulators) {
      if (!acc.available) continue;
      const tierFixtureIds = new Set(acc.legs.map((l) => l.fixtureId));
      for (const tip of tips) {
        if (tierFixtureIds.has(tip.fixture.id)) {
          tip.tiers = [...(tip.tiers || []), acc.tier];
        }
      }
    }

    const availableTiersCount = accumulators.filter((a) => a.available).length;
    const isThinSlate = availableTiersCount < accumulators.length;
    const oddFilterLabel = oddsPreset.minOdds > 1.05 ? ` with ${oddsPreset.shortLabel}` : '';
    const dayRangeDesc = dayPreset.days === 1 ? 'for Today' : `in ${dayPreset.label}`;
    const steamRej = gateFunnel.rejectedAdverseSteam ?? 0;
    const evRej = gateFunnel.rejectedNegativeEv ?? 0;
    let thinSlateMessage: string | undefined;
    if (tips.length === 0) {
      thinSlateMessage =
        gateFunnel.evaluatedCount > 0
          ? isValuePrecision
            ? `Thin slate ${dayRangeDesc}: ${gateFunnel.evaluatedCount} Melbet-priced upcoming fixtures evaluated, 0 passed all +EV precision gates${oddFilterLabel} (${gateFunnel.rejectedDataQuality} data/volatility · ${gateFunnel.rejectedUnprovenLeague} unproven/losing league · ${gateFunnel.rejectedOddsUnavailable} odds range · ${gateFunnel.rejectedConsensusGap} market disagreement · ${steamRej} adverse steam · ${evRej} negative EV · ${gateFunnel.rejectedProbFloor} prob floor).`
            : isStrict90
            ? `Thin slate ${dayRangeDesc}: ${gateFunnel.evaluatedCount} Melbet-priced upcoming fixtures evaluated, 0 passed all 90%+ precision gates${oddFilterLabel} (${gateFunnel.rejectedDataQuality} data/volatility · ${gateFunnel.rejectedUnprovenLeague} unproven/losing league · ${gateFunnel.rejectedOddsUnavailable} below min odd · ${gateFunnel.rejectedConsensusGap} market disagreement · ${steamRej} adverse steam · ${evRej} negative EV · ${gateFunnel.rejectedProbFloor} below prob floor).`
            : `No matches ${dayRangeDesc} cleared ${preset.shortLabel}${oddFilterLabel} (${gateFunnel.evaluatedCount} evaluated · ${gateFunnel.rejectedDataQuality} data/volatility · ${gateFunnel.rejectedOddsUnavailable} below min odd · ${gateFunnel.rejectedConsensusGap} market disagreement · ${steamRej} adverse steam · ${gateFunnel.rejectedProbFloor} outside range). Try a wider day or probability range.`
          : isValuePrecision
          ? `No upcoming Melbet-priced fixtures ${dayRangeDesc} currently clear the 70–80%+ EV gates${oddFilterLabel}.`
          : isStrict90
          ? `No upcoming Melbet-priced fixtures ${dayRangeDesc} currently meet the 90%+ precision accumulator gates${oddFilterLabel}.`
          : `No upcoming Melbet-priced fixtures ${dayRangeDesc} currently match ${preset.shortLabel}${oddFilterLabel}.`;
    } else if (availableTiersCount === 0) {
      thinSlateMessage = isValuePrecision
        ? `Thin slate ${dayRangeDesc}: ${tips.length} +EV fixture${tips.length === 1 ? '' : 's'} qualified${oddFilterLabel}, but could not build diversified slips without violating reuse/market-family caps.`
        : isStrict90
        ? `Thin slate ${dayRangeDesc}: ${tips.length} safe fixture${tips.length === 1 ? '' : 's'} qualified${oddFilterLabel}, but none could form a 90%+ combined slip without lowering accuracy gates.`
        : `${tips.length} fixture${tips.length === 1 ? '' : 's'} ${dayRangeDesc} matched ${preset.shortLabel}${oddFilterLabel}, but could not fill diversified accumulator slips.`;
    } else if (availableTiersCount < accumulators.length) {
      const missingLabels = accumulators
        .filter((a) => !a.available)
        .map((a) => a.label)
        .join(', ');
      thinSlateMessage = isValuePrecision
        ? `Selective slate (${dayPreset.shortLabel}): ${availableTiersCount} of ${accumulators.length} +EV slips active${oddFilterLabel}. Withheld (${missingLabels}) to preserve +EV, market-family, and reuse caps.`
        : isStrict90
        ? `Selective slate (${dayPreset.shortLabel}): ${availableTiersCount} of ${accumulators.length} precision slips active${oddFilterLabel}. Withheld (${missingLabels}) rather than lowering the 90%+ slip target.`
        : `${availableTiersCount} of ${accumulators.length} ${preset.shortLabel}${oddFilterLabel} slips active (${dayPreset.shortLabel}). Unavailable: ${missingLabels}.`;
    }

    const slateDiagnostics: FeaturedSlateDiagnostics = {
      batchDate,
      dayRange: dayPreset.key,
      dayRangeLabel: dayPreset.label,
      regime: activeRegime,
      targetSlipProbability: isStrict90 ? PRECISION_TARGET_SLIP_PROB : preset.minProb,
      minProbabilityRequired: MIN_TIER_A_PROB,
      minGroupOddsRequired: MIN_MELBET_ODD,
      totalUpcomingWithMelbetOdds,
      qualifiedFixtureCount: tips.length,
      maxAchievableCombinedOdds,
      isThinSlate,
      gateFunnel,
      ...(thinSlateMessage ? { thinSlateMessage } : {}),
    };

    // Persist pre-kickoff snapshot to SQLite (safe no-op after kickoff; raw/calibrated/devigged stored separately)
    const nowIso = new Date().toISOString();
    const legRecords: FeaturedTipLegRecord[] = tips.map((tip) => ({
      id: `${batchDate}_${cleanFixtureId(tip.fixture.id)}`,
      batchDate,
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
      modelProb: Number((tip.rawModelProb ?? tip.market.probability).toFixed(4)),
      rawModelProb: tip.rawModelProb,
      calibratedProb: tip.calibratedProb,
      deviggedMarketProb: tip.deviggedMarketProb,
      overround: tip.overround,
      regime: activeRegime,
      melbetOdds: Number(tip.odds.toFixed(2)),
      fairOdds: Number(tip.fairOdds.toFixed(2)),
      evEdge: Number(tip.evEdge.toFixed(4)),
      kellyFraction: Number(tip.kellyStakeFraction.toFixed(4)),
      compositeScore: Number((tip.compositeScore ?? 50).toFixed(2)),
      convictionTier: tip.convictionTier,
      convictionScore: tip.convictionScore,
      leagueAccuracy: tip.leagueAccuracy,
      steamDelta: tip.steamDelta,
      effectiveProb: tip.effectiveProb,
      consensusGap: tip.consensusGap,
      completenessScore: tip.completenessScore,
      marketTier: tip.marketTier,
      tiers: tip.tiers || [],
      status: 'PENDING',
      homeScore: null,
      awayScore: null,
      snapshotLocked: false,
      createdAt: nowIso,
      settledAt: null,
    }));

    if (isDefaultQuery || isValuePrecision || isStrict90) {
      featuredTipsDb.saveDailySnapshot(batchDate, legRecords, accumulators);
    }

    const maxEvEdge = tips.length > 0 ? Number(Math.max(...tips.map((t) => t.evEdge)).toFixed(4)) : 0;
    const avgEvEdge =
      tips.length > 0
        ? Number((tips.reduce((acc, tip) => acc + tip.evEdge, 0) / tips.length).toFixed(4))
        : 0;

    const payloadObj: FeaturedTipsResponse = {
      success: true,
      evOnly: false,
      regime: activeRegime,
      batchDate,
      dayRange: dayPreset.key,
      dayRangeLabel: dayPreset.label,
      count: tips.length,
      totalOdds: maxAchievableCombinedOdds,
      avgEvEdge,
      maxEvEdge,
      minEvThreshold: minEvBase,
      tips,
      accumulators,
      slateDiagnostics,
      comboMarketsByFixture,
      maxLeagueAccuracy: maxLeagueAccuracy > 0 ? maxLeagueAccuracy : undefined,
    };

    const jsonPayload = JSON.stringify(payloadObj);
    const etag = makeEtag(jsonPayload);

    const freshCacheEntry: CachedSerializedResponse = {
      jsonPayload,
      etag,
      timestamp: Date.now(),
    };
    if (isDefaultQuery) {
      this.featuredTipsCache = freshCacheEntry;
    } else {
      this.featuredTipsByRangeCache.set(cacheKey, freshCacheEntry);
    }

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
                resolvedMelbetOdds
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
      if (isExcludedLeague(code, name, country, url, stage)) return false;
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
        if (!isExcludedLeague(ml.code, ml.name, ml.country, undefined, ml.rawTitle) && !map.has(key)) {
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
      for (const l of GLOBAL_LEAGUES_DATASET) {
        if (isAllowedOnLeagueList(l.code, l.name, l.country)) {
          map.set(l.code.toLowerCase(), {
            code: l.code,
            name: l.name,
            country: l.country,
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

      const seen = new Set<LeagueOptionDTO>();
      const hits: LeagueOptionDTO[] = [];
      for (const k of keys) {
        const list = catalogBuckets.get(k);
        if (!list) continue;
        for (const entry of list) {
          if (seen.has(entry)) continue;
          seen.add(entry);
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

    // Only append historical-only entries during cold-start before the canonical Melbet list is loaded
    if (!melbetLoaded) {
      for (const hist of rankedHistory) {
        const existingMatches = findCatalogMatches(hist.code, hist.name, hist.country);
        if (existingMatches.length === 0 && isAllowedOnLeagueList(hist.code, hist.name, hist.country)) {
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
    for (const hist of rankedHistory) {
      const matchingEntries = findCatalogMatches(hist.code, hist.name, hist.country);
      if (matchingEntries.length === 0) continue;

      // Prefer exact code match or canonical slug match when picking the primary ranked row
      const primaryEntry =
        matchingEntries.find(
          (entry) => entry.code.toLowerCase() === (hist.code || '').toLowerCase()
        ) || matchingEntries[0];

      for (const entry of matchingEntries) {
        entry.historyWon = hist.won;
        entry.historyLost = hist.lost;
        entry.historyVoid = hist.voidCount;
        entry.historySettled = hist.settled;
        entry.historyWinRate = hist.winRate;
        entry.historyLossRate = hist.lossRate;
      }

      if (
        hist.isTopWinning &&
        hist.topWinningRank !== undefined &&
        !assignedWinRanks.has(hist.topWinningRank)
      ) {
        assignedWinRanks.add(hist.topWinningRank);
        primaryEntry.isTopWinning = true;
        primaryEntry.topWinningRank = hist.topWinningRank;
      }

      if (
        hist.isMostLosing &&
        hist.mostLosingRank !== undefined &&
        !assignedLossRanks.has(hist.mostLosingRank)
      ) {
        assignedLossRanks.add(hist.mostLosingRank);
        primaryEntry.isMostLosing = true;
        primaryEntry.mostLosingRank = hist.mostLosingRank;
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
          isExcludedLeague(ml.code, name, country, undefined, ml.rawTitle)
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
        isExcludedLeague(s.leagueCode, name, country, s.leagueUrl) ||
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
        isExcludedLeague(code, name, country, d.leagueUrl, d.tournament) ||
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
      for (const g of GLOBAL_LEAGUES_DATASET) {
        const country = (g.country || 'International').trim();
        if (
          isSimulationLeague(g.code, g.name, country) ||
          isExcludedLeague(g.code, g.name, country)
        ) {
          continue;
        }
        const existing = findExisting(g.code, g.name, country);
        if (existing) continue;

        registerItem({
          code: g.code.toLowerCase(),
          name: g.name,
          country,
          hasStandings: false,
          teamCount: 0,
          groupCount: 0,
          popularityScore: getLeaguePopularityScore(g.code, g.name, `${country}: ${g.name}`),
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
    const excludeVolatile = db.getSettings()?.excludeVolatileLeagues !== false;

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
      if (excludeVolatile && (isKnownVolatileLeague(f.league) || isKnownVolatileLeague(f.leagueName))) {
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
