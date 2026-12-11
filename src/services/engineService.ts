import {
  Fixture,
  FixturesQueryResponse,
  FeaturedTipsResponse,
  FeaturedTipsEvaluationResponse,
  LiveFixturesResponse,
  LeagueOptionDTO,
  LeagueGroupDTO,
  EngineSettings,
  ProviderStatus,
  HeadToHeadMeasurement,
  StandingsCatalogItem,
  LeagueStandingTable,
  SlipBet,
  SqliteGateState,
  ScrapingGateState,
  LeagueVolatilityRecord,
  LeagueRuleProfile,
  TeamSuggestionsResponse,
  PublicPerformanceSummary,
  FavoriteLeagueEntry,
  ValueEdgeEvaluationResponse,
  LeaguePerformanceRankingsResponse,
} from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import { loggerService, TerminalLogEntry } from './loggerService.js';
import { ClientCache } from '../core/clientCache.js';
import { buildFavoriteFilterTokens, getFavoriteLeagues } from '../core/favoriteLeagues.js';
import { buildClientAuthHeaders, clearInMemoryAuthToken } from '../lib/authClient.js';
import { BrowserDbSyncService } from './browserDbSyncService.js';
import type { BrowserSqliteMetadata } from '../core/browserSqliteStore.js';

let localSettings: EngineSettings = {
  rollingMatchWindow: 15,
  safeWinThreshold: 0.72,
  homeAdvantageFactor: 1.12,
  formDecayRate: 0.85,
  autoSyncDaily: true,
};

const PROVIDER_METADATA: ProviderStatus[] = [
  {
    id: 'FLASHSCORE',
    name: 'Flashscore Live Scraper',
    type: 'SCRAPER',
    status: 'ONLINE',
    description: 'Direct FlashscoreScraping engine extracting live match results, in-play statistics, worldwide fixtures, and results directly from Flashscore.',
    latencyMs: 14,
    features: ['Direct Flashscore Feed Scraper', 'Real-Time In-Play Scores', '50+ Worldwide Leagues & Cups', 'Live Statistics & Results', 'Instant SQLite Sync'],
  },
];

export class EngineService {
  private static loadDataGateKnown = false;
  private static loadDataEnabledState = false;

  public static setClientLoadDataEnabled(enabled: boolean, known = true): void {
    this.loadDataGateKnown = known;
    this.loadDataEnabledState = Boolean(enabled);
  }

  public static isClientLoadDataBlocked(): boolean {
    return this.loadDataGateKnown && !this.loadDataEnabledState;
  }

  private static buildBlockedFeaturedTipsEvaluation(): FeaturedTipsEvaluationResponse {
    return {
      success: false,
      sqliteBlocked: true,
      summary: {
        totalLegs: 0,
        settledLegs: 0,
        wonLegs: 0,
        lostLegs: 0,
        voidLegs: 0,
        pendingLegs: 0,
        legHitRate: 0,
        avgLegModelProb: 0,
        avgLegOdds: 0,
        legFlatRoiPct: 0,
        totalSlips: 0,
        settledSlips: 0,
        wonSlips: 0,
        lostSlips: 0,
        voidSlips: 0,
        pendingSlips: 0,
        slipWinRate: 0,
        slipFlatRoiPct: 0,
        byTier: {
          LOW: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEDIUM: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        },
      },
      accumulators: [],
      legs: [],
    };
  }

  private static inFlightGetRequests = new Map<string, Promise<any>>();
  private static inFlightBetsPromise: Promise<SlipBet[]> | null = null;
  private static cachedBetsList: SlipBet[] | null = null;
  private static cachedBetsTime = 0;
  private static inFlightCalibrationPromise: Promise<any> | null = null;
  private static cachedCalibrationData: any = null;
  private static cachedCalibrationTime = 0;

  private static async safeJsonFetch(url: string, options?: RequestInit): Promise<any> {
    const isGet = !options?.method || options.method.toUpperCase() === 'GET';
    const canDeduplicate = isGet && options?.cache !== 'no-store';

    if (canDeduplicate && this.inFlightGetRequests.has(url)) {
      return this.inFlightGetRequests.get(url)!;
    }

    const fetchPromise = (async () => {
      const maxRetries = isGet ? 2 : 0;
      let attempt = 0;

      while (attempt <= maxRetries) {
        attempt++;
        const controller = new AbortController();
        const timeoutMs = isGet ? 25000 : 75000;
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const fetchHeaders = buildClientAuthHeaders(options?.headers);
          if (!fetchHeaders['Accept']) {
            fetchHeaders['Accept'] = 'application/json';
          }

          const res = await fetch(url, {
            cache: options?.cache ?? 'default',
            credentials: 'include',
            ...options,
            headers: fetchHeaders,
            signal: controller.signal,
          });
          clearTimeout(timeoutId);

          const contentType = res.headers.get('content-type') || '';

          // If upstream proxy returns transient 502/503/504 while server is starting/restarting, retry
          const isProxyTransient = res.status === 502 || res.status === 503 || res.status === 504;
          if (isProxyTransient && attempt <= maxRetries && isGet) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 600));
            continue;
          }

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            const isHtml = contentType.includes('text/html') || errText.trim().startsWith('<');
            let parsedErrorJson: any = null;
            if (!isHtml && contentType.includes('application/json') && errText) {
              try {
                parsedErrorJson = JSON.parse(errText);
              } catch {}
            }
            if (res.status === 401) {
              clearInMemoryAuthToken();
            }
            const isExpectedGateBlock =
              res.status === 409 && Boolean(parsedErrorJson?.sqliteBlocked || parsedErrorJson?.scrapingBlocked);
            const isExpectedAuthBlock = res.status === 401 || res.status === 403;

            // Avoid logging errors when polling logs or expected auth/gate blocks
            const isLogsQuery = url.includes('/api/logs');
            const isGatewayError =
              isProxyTransient ||
              errText.includes('Application failed to respond') ||
              errText.includes('Bad Gateway');

            if (!isExpectedGateBlock && !isExpectedAuthBlock && !isLogsQuery) {
              loggerService.addLog({
                level: isGatewayError ? 'WARN' : (res.status >= 500 ? 'ERROR' : 'WARN'),
                category: 'DATA_FETCH',
                source: 'EngineService',
                message: isGatewayError
                  ? `Server temporarily reconnecting (${res.status} on ${url})`
                  : `Data fetch HTTP ${res.status} on ${url}`,
                details: {
                  url,
                  status: res.status,
                  statusText: res.statusText,
                  response: isHtml ? errText.slice(0, 150) : errText,
                },
              });
            }
            if (parsedErrorJson && typeof parsedErrorJson === 'object') {
              return { ...parsedErrorJson, success: false, httpStatus: res.status };
            }
            return null;
          }

          const text = await res.text();
          if (!text || text.trim() === '') {
            return null;
          }

          if (contentType.includes('text/html') || text.trim().startsWith('<')) {
            if (attempt <= maxRetries && isGet) {
              await new Promise((resolve) => setTimeout(resolve, 500));
              continue;
            }
            return null;
          }

          try {
            return JSON.parse(text);
          } catch (jsonErr: any) {
            loggerService.addLog({
              level: 'WARN',
              category: 'DATA_FETCH',
              source: 'EngineService',
              message: `JSON parse notice on ${url}: ${jsonErr.message}`,
              details: { url, error: jsonErr.message, snippet: text.slice(0, 200) },
            });
            return null;
          }
        } catch (err: any) {
          clearTimeout(timeoutId);
          const errObj = err instanceof Error ? err : new Error(String(err));
          const isAbort = errObj.name === 'AbortError' || errObj.message.toLowerCase().includes('abort');

          // Transient network hiccup during server restart: retry
          if (!isAbort && attempt <= maxRetries && isGet) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 600));
            continue;
          }

          if (!isAbort && !url.includes('/api/logs')) {
            loggerService.addLog({
              level: 'WARN',
              category: 'DATA_FETCH',
              source: 'EngineService',
              message: `Network fetch note on ${url}: ${errObj.message}`,
              details: { url, error: errObj.message },
            });
          }
          return null;
        }
      }
      return null;
    })();

  if (canDeduplicate) {
    this.inFlightGetRequests.set(url, fetchPromise);
    fetchPromise.finally(() => {
      this.inFlightGetRequests.delete(url);
    });
  }

  return fetchPromise;
}

  public static buildQueryFixturesCacheKey(params?: {
    league?: string;
    favLeagues?: string[];
    dateFilter?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
  }): string {
    const popularKey =
      params?.marketFilter === 'POPULAR' && params?.popularMarkets?.length
        ? params.popularMarkets.slice(0, 3).join(',')
        : '';
    const favKey =
      params?.league === 'FAVORITES'
        ? (params.favLeagues ?? buildFavoriteFilterTokens()).join('|')
        : '';
    return [
      'query',
      params?.league || 'ALL',
      favKey,
      params?.dateFilter || 'ALL',
      params?.startDate || '',
      params?.endDate || '',
      (params?.search || '').trim().toLowerCase(),
      params?.sortBy || 'DEFAULT',
      params?.marketFilter || 'MOST_LIKELY',
      popularKey,
    ].join('_');
  }

  public static async queryFixtures(
    params?: {
      league?: string;
      favLeagues?: string[];
      dateFilter?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      sortBy?: string;
      marketFilter?: string;
      popularMarkets?: string[];
    },
    options?: { forceRefresh?: boolean; signal?: AbortSignal }
  ): Promise<FixturesQueryResponse> {
    if (this.isClientLoadDataBlocked()) {
      return {
        success: true,
        provider: 'FLASHSCORE',
        count: 0,
        totalDatabaseCount: 0,
        resolvedDateFilter: params?.dateFilter === 'AUTO' ? 'TODAY' : (params?.dateFilter || 'ALL'),
        fixtures: [],
        groups: [],
        sqliteBlocked: true,
      };
    }

    const resolvedFavLeagues =
      params?.league === 'FAVORITES'
        ? (params.favLeagues ?? buildFavoriteFilterTokens())
        : undefined;
    const cacheKey = this.buildQueryFixturesCacheKey({
      ...params,
      favLeagues: resolvedFavLeagues,
    });
    const cached = options?.forceRefresh ? null : await ClientCache.getCachedQueryResponse(cacheKey);

    const urlParams = new URLSearchParams();
    if (params?.league && params.league !== 'ALL') urlParams.set('league', params.league);
    if (params?.league === 'FAVORITES') {
      urlParams.set('favLeagues', JSON.stringify(getFavoriteLeagues()));
    }
    if (params?.dateFilter) urlParams.set('dateFilter', params.dateFilter);
    if (params?.startDate) urlParams.set('startDate', params.startDate);
    if (params?.endDate) urlParams.set('endDate', params.endDate);
    if (params?.search && params.search.trim()) urlParams.set('search', params.search.trim());
    if (params?.sortBy && params.sortBy !== 'DEFAULT') urlParams.set('sortBy', params.sortBy);
    if (params?.marketFilter && params.marketFilter !== 'MOST_LIKELY') {
      urlParams.set('marketFilter', params.marketFilter);
    }
    if (params?.marketFilter === 'POPULAR' && params?.popularMarkets?.length) {
      urlParams.set('popularMarkets', params.popularMarkets.slice(0, 3).join(','));
    }
    if (options?.forceRefresh) urlParams.set('force', '1');

    const qs = urlParams.toString();
    const url = qs ? `/api/fixtures?${qs}` : '/api/fixtures';

    const fetchHeaders: Record<string, string> = { Accept: 'application/json' };
    if (!options?.forceRefresh && cached?.etag) {
      fetchHeaders['If-None-Match'] = cached.etag;
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timeoutId = setTimeout(() => controller.abort(), 75000);

    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(fetchHeaders),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (res.status === 304 && cached?.data) {
        return cached.data;
      }

      if (res.ok) {
        const text = await res.text();
        if (text) {
          const serverData = JSON.parse(text) as FixturesQueryResponse;
          if (serverData?.sqliteBlocked) {
            void ClientCache.clearDynamicData();
            return serverData;
          }
          if (serverData && serverData.success && Array.isArray(serverData.fixtures)) {
            const hasPopulatedCache = Boolean(cached?.data?.fixtures && cached.data.fixtures.length > 0);
            const isEmptyServerResponse =
              serverData.fixtures.length === 0 && Number(serverData.totalDatabaseCount ?? 0) === 0;
            if (!isEmptyServerResponse || !hasPopulatedCache || options?.forceRefresh) {
              const etag = res.headers.get('ETag') || undefined;
              const cacheTasks: Array<Promise<void>> = [
                ClientCache.setCachedQueryResponse(cacheKey, serverData, etag),
              ];
              // Also cache under resolved dateFilter key so AUTO -> TODAY reuses immediately
              if (params?.dateFilter === 'AUTO' && serverData.resolvedDateFilter) {
                const resolvedKey = this.buildQueryFixturesCacheKey({
                  ...params,
                  dateFilter: serverData.resolvedDateFilter,
                });
                cacheTasks.push(ClientCache.setCachedQueryResponse(resolvedKey, serverData, etag));
              }
              // Persist complete upcoming match list & predictions snapshot in Browser IndexedDB
              const isFullUpcomingSnapshotQuery =
                (!params?.league || params.league === 'ALL') &&
                (params?.dateFilter === 'ALL' || serverData.resolvedDateFilter === 'ALL') &&
                !(params?.search || '').trim() &&
                (!params?.sortBy || params.sortBy === 'DEFAULT') &&
                (!params?.marketFilter || params.marketFilter === 'MOST_LIKELY');
              if (isFullUpcomingSnapshotQuery && serverData.fixtures.length > 0) {
                cacheTasks.push(ClientCache.setCachedFullUpcomingSnapshot(serverData, etag));
              } else if (serverData.fixtures.some((f) => Boolean(f.prediction || f.hasPrediction))) {
                // If this query contains predictions, also make sure full upcoming snapshot has them
                cacheTasks.push(
                  ClientCache.getCachedFullUpcomingSnapshot().then(async (snap) => {
                    const existingCount = snap?.data?.fixtures?.length || 0;
                    const existingPredCount = (snap?.data?.fixtures || []).filter((f) => Boolean(f.prediction || f.hasPrediction)).length;
                    if (existingCount === 0 || existingPredCount < serverData.fixtures.length) {
                      await ClientCache.setCachedFullUpcomingSnapshot(serverData, etag);
                    }
                  }).catch(() => {})
                );
              }
              await Promise.all(cacheTasks).catch(() => {});
            }
            return serverData;
          }
        }
      }
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (err?.name !== 'AbortError') {
        console.warn('[EngineService] Network notice querying fixtures:', err?.message);
      }
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }

    if (cached?.data) {
      return cached.data;
    }

    const fallbackCached = await ClientCache.getCachedQueryResponse(cacheKey).catch(() => null);
    if (fallbackCached?.data && fallbackCached.data.fixtures?.length) {
      return fallbackCached.data;
    }

    return {
      success: false,
      provider: 'FLASHSCORE',
      count: 0,
      totalDatabaseCount: 0,
      resolvedDateFilter: params?.dateFilter === 'AUTO' ? 'TODAY' : (params?.dateFilter || 'ALL'),
      fixtures: [],
      groups: [],
    };
  }

  public static async getFeaturedTips(forceRefresh = false): Promise<FeaturedTipsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return { success: true, count: 0, totalOdds: 1.0, tips: [], accumulators: [], sqliteBlocked: true };
    }

    const cached = forceRefresh ? null : await ClientCache.getCachedFeaturedTips();
    const url = forceRefresh ? '/api/fixtures/featured-tips?force=1' : '/api/fixtures/featured-tips';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!forceRefresh && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = (await res.json()) as FeaturedTipsResponse;
        if (data?.sqliteBlocked) {
          void ClientCache.clearDynamicData();
          return data;
        }
        if (data && data.success && Array.isArray(data.tips)) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedFeaturedTips(data, etag);
          return data;
        }
      }
    } catch (err: any) {
      console.warn('[EngineService] Featured tips fetch notice:', err?.message);
    }

    return cached?.data || { success: false, count: 0, totalOdds: 1.0, tips: [], accumulators: [] };
  }

  public static async getCachedFeaturedTipsEvaluationSnapshot(): Promise<FeaturedTipsEvaluationResponse | null> {
    if (this.isClientLoadDataBlocked()) return null;
    const cached = await ClientCache.getCachedFeaturedTipsEvaluation();
    return cached?.data || null;
  }

  public static async getFeaturedTipsEvaluation(
    forceRefresh = false
  ): Promise<FeaturedTipsEvaluationResponse> {
    if (this.isClientLoadDataBlocked()) {
      return this.buildBlockedFeaturedTipsEvaluation();
    }

    const cached = await ClientCache.getCachedFeaturedTipsEvaluation();
    const url = forceRefresh
      ? '/api/fixtures/featured-tips/evaluation?force=1'
      : '/api/fixtures/featured-tips/evaluation';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!forceRefresh && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = (await res.json()) as FeaturedTipsEvaluationResponse;
        if (data?.sqliteBlocked) {
          return { ...this.buildBlockedFeaturedTipsEvaluation(), ...data, success: true, sqliteBlocked: true };
        }
        if (data && data.success && data.summary) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedFeaturedTipsEvaluation(data, etag);
          return data;
        }
      }
    } catch {}

    if (cached?.data) {
      return cached.data;
    }

    return {
      success: false,
      summary: {
        totalLegs: 0,
        settledLegs: 0,
        wonLegs: 0,
        lostLegs: 0,
        voidLegs: 0,
        pendingLegs: 0,
        legHitRate: 0,
        avgLegModelProb: 0,
        avgLegOdds: 0,
        legFlatRoiPct: 0,
        totalSlips: 0,
        settledSlips: 0,
        wonSlips: 0,
        lostSlips: 0,
        voidSlips: 0,
        pendingSlips: 0,
        slipWinRate: 0,
        slipFlatRoiPct: 0,
        byTier: {
          LOW: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEDIUM: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        },
      },
      accumulators: [],
      legs: [],
    };
  }

  private static buildBlockedValueEdgeEvaluation(): ValueEdgeEvaluationResponse {
    return {
      success: true,
      sqliteBlocked: true,
      summary: {
        totalPicks: 0,
        settledPicks: 0,
        wonPicks: 0,
        lostPicks: 0,
        voidPicks: 0,
        pendingPicks: 0,
        hitRate: 0,
        avgModelProb: 0,
        avgMelbetOdds: 0,
        avgEvEdge: 0,
        flatRoiPct: 0,
        totalProfitUnits: 0,
        byTier: {
          STRONG: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgEvEdge: 0, avgOdds: 0 },
          MODERATE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgEvEdge: 0, avgOdds: 0 },
          SLIGHT: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgEvEdge: 0, avgOdds: 0 },
        },
        byCategory: [],
      },
      recommendations: [],
    };
  }

  public static async getCachedValueEdgeEvaluationSnapshot(): Promise<ValueEdgeEvaluationResponse | null> {
    if (this.isClientLoadDataBlocked()) return null;
    const cached = await ClientCache.getCachedValueEdgeEvaluation();
    return cached?.data || null;
  }

  public static async getValueEdgeEvaluation(
    forceRefresh = false
  ): Promise<ValueEdgeEvaluationResponse> {
    if (this.isClientLoadDataBlocked()) {
      return this.buildBlockedValueEdgeEvaluation();
    }

    const cached = await ClientCache.getCachedValueEdgeEvaluation();
    const url = forceRefresh
      ? '/api/fixtures/value-bets/evaluation?force=1'
      : '/api/fixtures/value-bets/evaluation';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!forceRefresh && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = (await res.json()) as ValueEdgeEvaluationResponse;
        if (data?.sqliteBlocked) {
          return { ...this.buildBlockedValueEdgeEvaluation(), ...data, success: true, sqliteBlocked: true };
        }
        if (data && data.success && data.summary) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedValueEdgeEvaluation(data, etag);
          return data;
        }
      }
    } catch {}

    return cached?.data || { ...this.buildBlockedValueEdgeEvaluation(), success: false, sqliteBlocked: false };
  }

  public static async reconcileValueEdgeOutcomes(): Promise<ValueEdgeEvaluationResponse> {
    if (this.isClientLoadDataBlocked()) {
      return this.buildBlockedValueEdgeEvaluation();
    }
    const res = await this.safeJsonFetch('/api/fixtures/value-bets/reconcile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (res && res.success && res.summary) {
      const typed = res as ValueEdgeEvaluationResponse;
      void ClientCache.setCachedValueEdgeEvaluation(typed);
      return typed;
    }
    return this.getValueEdgeEvaluation(true);
  }

  public static async getLeaguePerformanceRankings(
    forceRefresh = false
  ): Promise<LeaguePerformanceRankingsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return {
        success: true,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        rankings: [],
      };
    }
    const cached = forceRefresh
      ? null
      : await ClientCache.getCachedLeaguePerformanceRankings().catch(() => null);
    const url = forceRefresh
      ? '/api/fixtures/leagues/performance?force=1'
      : '/api/fixtures/leagues/performance';
    const res = await this.safeJsonFetch(url, { cache: 'no-store' });
    if (res && res.success && Array.isArray(res.rankings)) {
      const typed = res as LeaguePerformanceRankingsResponse;
      void ClientCache.setCachedLeaguePerformanceRankings(typed);
      return typed;
    }
    if (cached?.data && Array.isArray(cached.data.rankings)) {
      return cached.data;
    }
    return {
      success: false,
      totalLeagues: 0,
      topWinningCount: 0,
      mostLosingCount: 0,
      importedLeaguesCount: 0,
      rankings: [],
    };
  }

  public static async recomputeLeaguePerformanceRankings(): Promise<LeaguePerformanceRankingsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return {
        success: true,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        rankings: [],
      };
    }
    const res = await this.safeJsonFetch('/api/fixtures/leagues/performance/recompute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (res && res.success && Array.isArray(res.rankings)) {
      const typed = res as LeaguePerformanceRankingsResponse;
      void ClientCache.setCachedLeaguePerformanceRankings(typed);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('league-performance-updated', { detail: typed }));
      }
      return typed;
    }
    return this.getLeaguePerformanceRankings(true);
  }

  public static async clearImportedLeagueOutcomes(): Promise<LeaguePerformanceRankingsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return {
        success: true,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        rankings: [],
      };
    }
    const res = await this.safeJsonFetch('/api/fixtures/leagues/performance/clear-imported', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (res && res.success && Array.isArray(res.rankings)) {
      const typed = res as LeaguePerformanceRankingsResponse;
      void ClientCache.setCachedLeaguePerformanceRankings(typed);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('league-performance-updated', { detail: typed }));
      }
      return typed;
    }
    return this.getLeaguePerformanceRankings(true);
  }

  public static async getLeaguesCatalog(forceRefresh = false): Promise<LeagueOptionDTO[]> {
    if (this.isClientLoadDataBlocked()) {
      return [];
    }

    const cached = forceRefresh ? null : await ClientCache.getCachedLeagues();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (cached?.etag && !forceRefresh) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch('/api/fixtures/leagues', {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
        cache: 'no-cache',
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = await res.json();
        if (data?.sqliteBlocked) {
          void ClientCache.clearDynamicData();
          return [];
        }
        if (data && data.success && Array.isArray(data.leagues)) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedLeagues(data.leagues, etag);
          return data.leagues;
        }
      }
    } catch {}

    return cached?.data || [];
  }

  public static async getStandingsCatalog(): Promise<{ syncedCount: number; leagues: StandingsCatalogItem[] }> {
    if (this.isClientLoadDataBlocked()) {
      return { syncedCount: 0, leagues: [] };
    }
    const serverData = await this.safeJsonFetch('/api/fixtures/standings/catalog');
    if (serverData?.sqliteBlocked) {
      return { syncedCount: 0, leagues: [] };
    }
    if (serverData && serverData.success && Array.isArray(serverData.leagues)) {
      return {
        syncedCount: serverData.syncedCount ?? serverData.leagues.filter((l: StandingsCatalogItem) => l.hasStandings).length,
        leagues: serverData.leagues,
      };
    }
    return { syncedCount: 0, leagues: [] };
  }

  public static async getLeagueStandings(
    leagueCode: string,
    context?: {
      leagueUrl?: string;
      leagueName?: string;
      homeTeam?: string;
      awayTeam?: string;
    }
  ): Promise<LeagueStandingTable | null> {
    if (this.isClientLoadDataBlocked()) {
      return null;
    }
    const cleanCode = (leagueCode || 'england_premier_league').trim();
    const params = new URLSearchParams();
    if (context?.leagueUrl) params.set('leagueUrl', context.leagueUrl);
    if (context?.leagueName) params.set('leagueName', context.leagueName);
    if (context?.homeTeam) params.set('homeTeam', context.homeTeam);
    if (context?.awayTeam) params.set('awayTeam', context.awayTeam);
    const qs = params.toString();
    const url = `/api/fixtures/standings/${encodeURIComponent(cleanCode)}${qs ? `?${qs}` : ''}`;
    const serverData = await this.safeJsonFetch(url);
    if (serverData?.sqliteBlocked) {
      return null;
    }
    if (serverData && serverData.success && serverData.standings) {
      return serverData.standings as LeagueStandingTable;
    }
    return null;
  }

  public static async getSettings(): Promise<EngineSettings> {
    if (this.isClientLoadDataBlocked()) {
      return { ...localSettings };
    }

    const cached = await ClientCache.getCachedSettings();
    if (cached) {
      localSettings = cached;
    }

    const serverData = await this.safeJsonFetch('/api/settings');
    if (serverData && serverData.success && serverData.settings) {
      localSettings = serverData.settings;
      if (!serverData.sqliteBlocked) {
        void ClientCache.setCachedSettings(serverData.settings);
      }
      return serverData.settings;
    }
    return localSettings;
  }

  public static async getStorageStatus(): Promise<{
    loadDataEnabled?: boolean;
    sqliteGate?: SqliteGateState;
    scrapingGate?: ScrapingGateState;
    footballDb: {
      configured: boolean;
      status: 'CONNECTED' | 'DISCONNECTED' | 'NOT_CONFIGURED' | 'BLOCKED';
      url: string | null;
      latencyMs?: number;
      sizeMB?: number;
      error?: string;
    };
    predictionsDb: {
      configured: boolean;
      status: 'CONNECTED' | 'DISCONNECTED' | 'NOT_CONFIGURED' | 'BLOCKED';
      url: string | null;
      latencyMs?: number;
      error?: string;
    };
    storageEngine?: {
      status: string;
      mode: string;
      isDevPreview?: boolean;
      enabled?: boolean;
      initialized?: boolean;
      dbExists?: boolean;
      blockedReason?: SqliteGateState['blockedReason'];
      dbPath?: string;
      sizeMB?: number;
      sizeBytes?: number;
      journalMode?: string;
      tableCounts?: Record<string, number>;
    };
  } | null> {
    const serverData = await this.safeJsonFetch('/api/settings/storage-status', { cache: 'no-store' });
    if (serverData && serverData.success) {
      const enabled = Boolean(
        serverData.loadDataEnabled ?? (serverData.sqliteGate?.enabled && serverData.scrapingGate?.enabled)
      );
      this.setClientLoadDataEnabled(enabled, true);
      if (!enabled) {
        void ClientCache.clearDynamicData();
        void ClientCache.setCachedLiveScores([]);
      }
      return serverData as any;
    }
    return null;
  }

  public static async toggleLoadData(enabled: boolean): Promise<{
    success: boolean;
    loadDataEnabled?: boolean;
    sqliteGate?: SqliteGateState;
    scrapingGate?: ScrapingGateState;
    stats?: any;
    message?: string;
    error?: string;
  }> {
    const serverData = await this.safeJsonFetch('/api/settings/load-data-toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (serverData && serverData.success) {
      const resolvedEnabled = Boolean(serverData.loadDataEnabled ?? enabled);
      this.setClientLoadDataEnabled(resolvedEnabled, true);
      await Promise.all([
        ClientCache.clearDynamicData(),
        ClientCache.setCachedLiveScores([]),
      ]);
      return serverData;
    }
    return {
      success: false,
      error: serverData?.error || `Failed to switch Load Data ${enabled ? 'ON' : 'OFF'}.`,
    };
  }

  public static async toggleSqliteDb(enabled: boolean) {
    return this.toggleLoadData(enabled);
  }

  public static async toggleScraping(enabled: boolean) {
    return this.toggleLoadData(enabled);
  }

  public static async getScraperStatus(): Promise<{
    enabled?: boolean;
    scrapingGate?: ScrapingGateState;
    circuit: { state: 'CLOSED' | 'HALF_OPEN' | 'OPEN'; failureCount: number };
    rawFeedsCount: number;
    mirrors: Array<{ name: string; url: string; status: string }>;
  } | null> {
    const serverData = await this.safeJsonFetch('/api/settings/scraper-status', { cache: 'no-store' });
    if (serverData && serverData.success) {
      return {
        enabled: Boolean(serverData.enabled),
        scrapingGate: serverData.scrapingGate,
        circuit: serverData.circuit || { state: 'CLOSED', failureCount: 0 },
        rawFeedsCount: serverData.rawFeedsCount || 0,
        mirrors: serverData.mirrors || [],
      };
    }
    return null;
  }

  public static async updateSettings(newSettings: Partial<EngineSettings>): Promise<EngineSettings> {
    if (this.isClientLoadDataBlocked()) {
      localSettings = { ...localSettings, ...newSettings };
      return localSettings;
    }

    const serverData = await this.safeJsonFetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newSettings),
    });

    if (serverData && serverData.success && serverData.settings) {
      localSettings = serverData.settings;
      return serverData.settings;
    }

    localSettings = { ...localSettings, ...newSettings };
    return localSettings;
  }

  public static async pollBackgroundJob(
    jobId: string,
    options?: {
      onProgress?: (job: any) => void;
      signal?: AbortSignal;
      pollIntervalMs?: number;
      inactivityTimeoutMs?: number;
      maxDurationMs?: number;
    }
  ): Promise<{ success: boolean; job?: any; error?: string; cancelled?: boolean }> {
    const pollIntervalMs = options?.pollIntervalMs ?? 800;
    const inactivityTimeoutMs = options?.inactivityTimeoutMs ?? 135_000;
    const maxDurationMs = options?.maxDurationMs ?? 9 * 60 * 1000;
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let lastSignature = '';
    let consecutiveMissing = 0;

    while (true) {
      if (options?.signal?.aborted) {
        return { success: false, cancelled: true, error: 'Process cancelled by user.' };
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        if (options?.signal) {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          if (options.signal.aborted) {
            clearTimeout(timer);
            resolve();
          } else {
            options.signal.addEventListener('abort', onAbort, { once: true });
          }
        }
      });

      if (options?.signal?.aborted) {
        return { success: false, cancelled: true, error: 'Process cancelled by user.' };
      }

      const elapsed = Date.now() - startedAt;
      if (elapsed > maxDurationMs) {
        await this.cancelSyncJob(jobId).catch(() => false);
        const msg = `Background job timed out after ${Math.round(maxDurationMs / 1000)}s.`;
        loggerService.addLog({
          level: 'ERROR',
          category: 'ENGINE',
          source: 'EngineService',
          message: msg,
          details: { jobId, elapsedMs: elapsed },
        });
        return { success: false, error: msg };
      }

      let job = await this.getSyncJobStatus(jobId);
      if (!job) {
        const activeJob = await this.getActiveSyncJob();
        if (activeJob && activeJob.id === jobId) {
          job = activeJob;
        }
      }

      if (!job) {
        consecutiveMissing++;
        if (consecutiveMissing >= 5) {
          const msg = 'Background job state could not be found on server (server may have restarted or job expired).';
          loggerService.addLog({
            level: 'ERROR',
            category: 'DATA_FETCH',
            source: 'EngineService',
            message: msg,
            details: { jobId, consecutiveMissing },
          });
          return { success: false, error: msg };
        }
        continue;
      }

      consecutiveMissing = 0;

      const sig = `${job.status}|${job.progress}|${job.stepIndex}|${job.matchesCount}|${job.currentStep}|${job.lastUpdatedAt || ''}`;
      if (sig !== lastSignature) {
        lastSignature = sig;
        lastActivityAt = Date.now();
      } else if (Date.now() - lastActivityAt > inactivityTimeoutMs && (job.status === 'RUNNING' || job.status === 'PENDING')) {
        await this.cancelSyncJob(jobId).catch(() => false);
        const msg = `Background job stalled with no progress update for ${Math.round(inactivityTimeoutMs / 1000)}s.`;
        loggerService.addLog({
          level: 'ERROR',
          category: 'ENGINE',
          source: 'EngineService',
          message: msg,
          details: { jobId, lastStep: job.currentStep, progress: job.progress },
        });
        return { success: false, job, error: msg };
      }

      if (options?.onProgress) {
        options.onProgress(job);
      }

      if (job.status === 'COMPLETED') {
        return { success: true, job };
      }

      if (job.status === 'CANCELLED') {
        return { success: false, job, cancelled: true, error: job.error || 'Process cancelled by user.' };
      }

      if (job.status === 'FAILED') {
        return { success: false, job, error: job.error || 'Background process failed.' };
      }
    }
  }

  public static async updateUpcomingPredictions(
    onProgress?: (job: any) => void,
    signal?: AbortSignal,
    options?: { resetData?: boolean }
  ): Promise<{
    success: boolean;
    count?: number;
    skippedCount?: number;
    totalPredictionsCount?: number;
    upcomingCount?: number;
    stats?: any;
    message?: string;
    error?: string;
    cancelled?: boolean;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, error: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const resetData = Boolean(options?.resetData);

    // Purge dynamic cache only when user explicitly requested a data reset
    if (resetData) {
      await ClientCache.clearDynamicData().catch(() => {});
    }

    const startRes = await this.safeJsonFetch('/api/settings/update-predictions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetData }),
      signal,
    });

    if (!startRes || !startRes.success || !startRes.jobId) {
      return {
        success: false,
        cancelled: signal?.aborted,
        error: startRes?.error || (signal?.aborted ? 'Cancelled by user.' : 'Failed to start prediction update process'),
      };
    }

    const jobId = startRes.jobId;
    if (startRes.job && onProgress) {
      onProgress(startRes.job);
    }

    const pollRes = await this.pollBackgroundJob(jobId, {
      onProgress,
      signal,
      pollIntervalMs: 800,
      inactivityTimeoutMs: 150_000,
      maxDurationMs: 16 * 60 * 1000,
    });

    if (pollRes.success && pollRes.job) {
      const job = pollRes.job;
      return {
        success: true,
        count: job.matchesCount || 0,
        skippedCount: job.skippedCount || 0,
        totalPredictionsCount: job.predictionsCount || 0,
        upcomingCount: job.upcomingCount || 0,
        stats: job.stats,
        message: job.message || `Successfully recalculated predictions for ${job.matchesCount || 0} upcoming matches.`,
      };
    }

    return {
      success: false,
      cancelled: pollRes.cancelled,
      error: pollRes.error || 'Prediction recalculation encountered an error.',
    };
  }


  public static async startSyncJob(
    options?: {
      resetDatabase?: boolean;
      resetRawFeeds?: boolean;
    },
    signal?: AbortSignal
  ): Promise<{ success: boolean; jobId?: string; job?: any; error?: string }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, error: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const res = await this.safeJsonFetch('/api/providers/sync/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resetDatabase: options?.resetDatabase ?? true,
        resetRawFeeds: options?.resetRawFeeds ?? true,
      }),
      signal,
    });
    if (res && res.success && res.jobId) {
      return res;
    }
    return { success: false, error: res?.error || 'Failed to start background sync' };
  }

  public static async getSyncJobStatus(jobId: string): Promise<any | null> {
    const res = await this.safeJsonFetch(`/api/providers/sync/status/${jobId}`);
    return res && res.success ? res.job : null;
  }

  public static async getActiveSyncJob(): Promise<any | null> {
    if (this.isClientLoadDataBlocked()) {
      return null;
    }
    const res = await this.safeJsonFetch('/api/providers/sync/active');
    return res && res.success ? res.job : null;
  }

  public static async cancelSyncJob(jobId: string): Promise<boolean> {
    const res = await this.safeJsonFetch(`/api/providers/sync/cancel/${jobId}`, { method: 'POST' });
    return !!(res && res.success);
  }

  public static clearBrowserCookies(): void {
    if (typeof document === 'undefined' || !document.cookie) return;
    const rawCookies = document.cookie.split(';');
    const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
    const hostParts = hostname ? hostname.split('.') : [];
    const domains = new Set<string>(['']);
    if (hostname) {
      domains.add(hostname);
      domains.add(`.${hostname}`);
      for (let i = 1; i < hostParts.length - 1; i++) {
        const sub = hostParts.slice(i).join('.');
        domains.add(sub);
        domains.add(`.${sub}`);
      }
    }
    const paths = ['/', ''];
    for (const rawCookie of rawCookies) {
      const eqPos = rawCookie.indexOf('=');
      const name = (eqPos > -1 ? rawCookie.slice(0, eqPos) : rawCookie).trim();
      if (!name) continue;
      for (const path of paths) {
        const pathAttr = path ? `; path=${path}` : '';
        for (const domain of domains) {
          const domainAttr = domain ? `; domain=${domain}` : '';
          document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; max-age=0${pathAttr}${domainAttr}`;
        }
      }
    }
  }

  public static async clearClientStorage(): Promise<void> {
    try {
      this.clearBrowserCookies();
    } catch {}

    if (typeof localStorage !== 'undefined') {
      const theme = localStorage.getItem('theme');
      const colorTheme = localStorage.getItem('app_color_theme');
      const favLeagues = localStorage.getItem('apex_favorite_leagues_v1');
      const workspaceLocal = localStorage.getItem('apex_workspace_state_v1');
      localStorage.clear();
      if (theme) localStorage.setItem('theme', theme);
      if (colorTheme) localStorage.setItem('app_color_theme', colorTheme);
      if (favLeagues) localStorage.setItem('apex_favorite_leagues_v1', favLeagues);
      if (workspaceLocal) localStorage.setItem('apex_workspace_state_v1', workspaceLocal);
    }
    if (typeof sessionStorage !== 'undefined') {
      const workspaceSession = sessionStorage.getItem('apex_workspace_session_v1');
      sessionStorage.clear();
      if (workspaceSession) sessionStorage.setItem('apex_workspace_session_v1', workspaceSession);
    }

    await ClientCache.clearDynamicData().catch(() => {});

    if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
      try {
        const dbs = await indexedDB.databases();
        for (const dbInfo of dbs) {
          if (
            dbInfo.name &&
            !dbInfo.name.startsWith('workbox-') &&
            dbInfo.name !== 'football_sqlite_browser_store' &&
            dbInfo.name !== 'football_engine_client_cache'
          ) {
            indexedDB.deleteDatabase(dbInfo.name);
          }
        }
      } catch {
        // Fallback
      }
    }

    if (typeof window !== 'undefined' && 'caches' in window && typeof window.caches?.keys === 'function') {
      try {
        const keys = await window.caches.keys();
        await Promise.all(
          keys
            .filter(
              (key) =>
                !key.startsWith('workbox-') &&
                !key.startsWith('google-fonts-')
            )
            .map((key) => window.caches.delete(key))
        );
      } catch {
        // Ignore CacheStorage cleanup errors
      }
    }
  }

  public static async resetAndSyncDatabase(
    onProgress?: (job: any) => void,
    signal?: AbortSignal,
    options?: { resetData?: boolean }
  ): Promise<{
    success: boolean;
    message: string;
    matchesCount?: number;
    upcomingCount?: number;
    predictionsCount?: number;
    historicalPredictionsCount?: number;
    livePredictionsCount?: number;
    stats?: any;
    cancelled?: boolean;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, message: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const resetData = Boolean(options?.resetData);

    // 0. Purge all browser cookies, client storage, and cached data only when user explicitly requested a reset
    if (resetData) {
      await this.clearClientStorage().catch(() => {});
    }

    // 1. Initiate async background sync job respecting resetData choice
    const startRes = await this.startSyncJob(
      { resetDatabase: resetData, resetRawFeeds: resetData },
      signal
    );

    if (!startRes.success || !startRes.jobId) {
      return {
        success: false,
        cancelled: signal?.aborted,
        message: startRes.error || (signal?.aborted ? 'Cancelled by user.' : 'Failed to start Full Data Sync job'),
      };
    }

    const jobId = startRes.jobId;
    if (startRes.job && onProgress) {
      onProgress(startRes.job);
    }

    const pollRes = await this.pollBackgroundJob(jobId, {
      onProgress,
      signal,
      pollIntervalMs: 1000,
      inactivityTimeoutMs: 135_000,
      maxDurationMs: 9 * 60 * 1000,
    });

    if (pollRes.success && pollRes.job) {
      const job = pollRes.job;
      return {
        success: true,
        message: job.message || 'Database and feeds successfully reset and synchronized',
        matchesCount: job.matchesCount || 0,
        upcomingCount: job.upcomingCount || 0,
        predictionsCount: job.predictionsCount || 0,
        historicalPredictionsCount: job.historicalPredictionsCount || 0,
        livePredictionsCount: job.livePredictionsCount || 0,
        stats: job.stats,
      };
    }

    return {
      success: false,
      cancelled: pollRes.cancelled,
      message: pollRes.error || 'Full Data Sync encountered an error.',
    };
  }

  public static async syncHistoryOnly(): Promise<{
    success: boolean;
    message: string;
    count?: number;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, message: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const serverData = await this.safeJsonFetch('/api/providers/flashscore/sync-history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (serverData && serverData.success) {
      return serverData;
    }
    return {
      success: false,
      message: serverData?.error || 'Failed to sync historical scraper data',
    };
  }

  public static async getProviders(): Promise<ProviderStatus[]> {
    const serverData = await this.safeJsonFetch('/api/providers');
    if (serverData && serverData.success && Array.isArray(serverData.providers)) {
      return serverData.providers;
    }

    return PROVIDER_METADATA;
  }

  public static async getStats(): Promise<{
    totalMatches: number;
    totalTeams: number;
    leagues: any[];
    rawFeedsCount?: number;
    upcomingCount?: number;
    predictionsCount?: number;
    sqliteBlocked?: boolean;
    sqliteGate?: SqliteGateState;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return {
        totalMatches: 0,
        totalTeams: 0,
        leagues: [],
        sqliteBlocked: true,
      };
    }

    const serverData = await this.safeJsonFetch('/api/stats', { cache: 'no-store' });
    if (serverData && serverData.success && serverData.stats) {
      return {
        ...serverData.stats,
        sqliteBlocked: Boolean(serverData.sqliteBlocked),
        sqliteGate: serverData.sqliteGate,
      };
    }

    return {
      totalMatches: 0,
      totalTeams: 0,
      leagues: [],
    };
  }

  public static async getMatchDetail(fixtureId: string): Promise<Fixture | null> {
    if (this.isClientLoadDataBlocked()) {
      return null;
    }
    const serverData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}`);
    if (serverData?.sqliteBlocked) {
      return null;
    }
    if (serverData && serverData.success && serverData.fixture) {
      return serverData.fixture;
    }
    return null;
  }

  public static async getMatchHeadToHead(
    fixtureId: string,
    homeTeam?: string,
    awayTeam?: string
  ): Promise<HeadToHeadMeasurement | null> {
    if (this.isClientLoadDataBlocked()) {
      return null;
    }
    const params = new URLSearchParams();
    if (homeTeam) params.set('home', homeTeam);
    if (awayTeam) params.set('away', awayTeam);
    const query = params.toString() ? `?${params.toString()}` : '';

    const serverData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}/h2h${query}`);
    if (serverData?.sqliteBlocked) {
      return null;
    }
    if (serverData && serverData.success && serverData.h2h) {
      return serverData.h2h;
    }

    const detailData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}`);
    if (detailData && detailData.success && detailData.fixture?.prediction?.measurements?.h2h) {
      return detailData.fixture.prediction.measurements.h2h;
    }

    return null;
  }

  public static async queryLiveFixtures(params?: {
    league?: string;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
    limit?: number;
  }): Promise<LiveFixturesResponse> {
    if (this.isClientLoadDataBlocked()) {
      return { success: true, provider: 'FLASHSCORE', count: 0, fixtures: [], groups: [], sqliteBlocked: true };
    }

    const league = params?.league || 'ALL';
    const search = (params?.search || '').trim();
    const sortBy = params?.sortBy || 'DEFAULT';
    const marketFilter = params?.marketFilter || 'MOST_LIKELY';
    const popularMarkets = params?.popularMarkets;
    const popularKey = marketFilter === 'POPULAR' && popularMarkets?.length ? popularMarkets.slice(0, 3).join(',') : '';
    const limit = params?.limit ?? 200;

    const favKey = league === 'FAVORITES' ? buildFavoriteFilterTokens().join('|') : '';
    const cacheKey = `live_${league}_${favKey}_${search.toLowerCase()}_${sortBy}_${marketFilter}_${popularKey}`;
    const cached = await ClientCache.getCachedLiveFixtures(cacheKey);

    const urlParams = new URLSearchParams();
    if (league !== 'ALL') urlParams.set('league', league);
    if (league === 'FAVORITES') {
      urlParams.set('favLeagues', JSON.stringify(getFavoriteLeagues()));
    }
    if (search) urlParams.set('search', search);
    if (sortBy !== 'DEFAULT') urlParams.set('sortBy', sortBy);
    if (marketFilter !== 'MOST_LIKELY') urlParams.set('marketFilter', marketFilter);
    if (popularKey) urlParams.set('popularMarkets', popularKey);
    urlParams.set('limit', String(limit));

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch(`/api/fixtures/live?${urlParams.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = (await res.json()) as LiveFixturesResponse;
        if (data?.sqliteBlocked) {
          void ClientCache.clearDynamicData();
          return data;
        }
        if (data && data.success && Array.isArray(data.fixtures)) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedLiveFixtures(cacheKey, data, etag);
          return data;
        }
      }
    } catch {}

    return cached?.data || { success: false, provider: 'FLASHSCORE', count: 0, fixtures: [], groups: [] };
  }

  public static async getLiveScores(): Promise<LiveScore[]> {
    if (this.isClientLoadDataBlocked()) {
      return [];
    }

    const cached = await ClientCache.getCachedLiveScores();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch('/api/providers/live-scores', {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = await res.json();
        const etag = res.headers.get('ETag') || undefined;
        if (data?.scrapingBlocked) {
          void ClientCache.setCachedLiveScores([], etag);
          return [];
        }
        if (data && data.success && Array.isArray(data.scores)) {
          void ClientCache.setCachedLiveScores(data.scores, etag);
          return data.scores;
        }
      }
    } catch {}

    return cached?.data || [];
  }

  public static async getCachedHistoricalEvaluationSnapshot(
    league = 'ALL',
    limit = 0,
    options?: {
      search?: string;
      sortBy?: string;
      marketFilter?: string;
      popularMarkets?: string[];
    }
  ): Promise<{
    matches: Fixture[];
    groups: LeagueGroupDTO[];
    summary: any;
  } | null> {
    if (this.isClientLoadDataBlocked()) return null;
    const search = (options?.search || '').trim();
    const sortBy = options?.sortBy || 'DEFAULT';
    const marketFilter = options?.marketFilter || 'MOST_LIKELY';
    const popularKey =
      marketFilter === 'POPULAR' && options?.popularMarkets?.length
        ? options.popularMarkets.slice(0, 3).join(',')
        : '';
    const favKey = league === 'FAVORITES' ? buildFavoriteFilterTokens().join('|') : '';
    const cacheKey = `history_v2_${league}_${favKey}_${limit}_${search.toLowerCase()}_${sortBy}_${marketFilter}_${popularKey}`;
    const cached = await ClientCache.getEntry<{ matches: Fixture[]; groups: LeagueGroupDTO[]; summary: any }>(cacheKey);
    return cached?.data || null;
  }

  public static async getHistoricalEvaluation(
    league = 'ALL',
    limit = 200,
    refresh = false,
    options?: {
      search?: string;
      sortBy?: string;
      marketFilter?: string;
      popularMarkets?: string[];
    }
  ): Promise<{
    matches: Fixture[];
    groups: LeagueGroupDTO[];
    summary: {
      upcomingFixturesInDb: number;
      totalPredictions: number;
      upcomingPredictions: number;
      livePredictions: number;
      completedWithScore: number;
      completedAwaitingScore: number;
    } | null;
    sqliteBlocked?: boolean;
    sqliteGate?: SqliteGateState;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return {
        matches: [],
        groups: [],
        summary: null,
        sqliteBlocked: true,
      };
    }

    const search = (options?.search || '').trim();
    const sortBy = options?.sortBy || 'DEFAULT';
    const marketFilter = options?.marketFilter || 'MOST_LIKELY';
    const popularKey =
      marketFilter === 'POPULAR' && options?.popularMarkets?.length
        ? options.popularMarkets.slice(0, 3).join(',')
        : '';
    const favKey = league === 'FAVORITES' ? buildFavoriteFilterTokens().join('|') : '';
    const cacheKey = `history_v2_${league}_${favKey}_${limit}_${search.toLowerCase()}_${sortBy}_${marketFilter}_${popularKey}`;
    const cached = await ClientCache.getEntry<{ matches: Fixture[]; groups: LeagueGroupDTO[]; summary: any }>(cacheKey);

    const params = new URLSearchParams();
    if (league !== 'ALL') params.set('league', league);
    if (league === 'FAVORITES') {
      params.set('favLeagues', JSON.stringify(getFavoriteLeagues()));
    }
    params.set('limit', String(limit));
    if (search) params.set('search', search);
    if (sortBy !== 'DEFAULT') params.set('sortBy', sortBy);
    if (marketFilter !== 'MOST_LIKELY') params.set('marketFilter', marketFilter);
    if (popularKey) params.set('popularMarkets', popularKey);
    if (refresh) params.set('refresh', 'true');

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!refresh && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    try {
      const res = await fetch(`/api/fixtures/history?${params.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const serverData = await res.json();
        if (serverData?.sqliteBlocked) {
          void ClientCache.clearDynamicData();
          return {
            matches: [],
            groups: [],
            summary: serverData.summary || null,
            sqliteBlocked: true,
            sqliteGate: serverData.sqliteGate,
          };
        }
        if (serverData && serverData.success && Array.isArray(serverData.matches)) {
          const result = {
            matches: serverData.matches,
            groups: Array.isArray(serverData.groups) ? serverData.groups : [],
            summary: serverData.summary || null,
          };
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setEntry(cacheKey, result, etag);
          return result;
        }
      }
    } catch {}

    return cached?.data || { matches: [], groups: [], summary: null };
  }

  public static async exportPredictions(sortByProb?: 'desc' | 'asc'): Promise<{
    success: boolean;
    format?: string;
    version?: string;
    exportedAt?: string;
    count?: number;
    predictions?: any[];
    error?: string;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, error: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const query = sortByProb ? `?sortByProb=${sortByProb}` : '';
    const serverData = await this.safeJsonFetch(`/api/fixtures/predictions/export${query}`);
    if (serverData && serverData.success) {
      return serverData;
    }
    return {
      success: false,
      error: serverData?.error || 'Failed to export predictions',
    };
  }

  public static async downloadPredictionsJson(sortByProb?: 'desc' | 'asc'): Promise<{
    success: boolean;
    count?: number;
    filename?: string;
    error?: string;
  }> {
    try {
      const res = await this.exportPredictions(sortByProb);
      if (!res.success || !res.predictions) {
        return {
          success: false,
          error: res.error || 'Failed to retrieve predictions for export',
        };
      }

      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = `apex_1x2_predictions_${dateStr}.json`;
      const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      return {
        success: true,
        count: res.count ?? res.predictions.length,
        filename,
      };
    } catch (err: any) {
      console.error('Error downloading predictions JSON:', err);
      return {
        success: false,
        error: err?.message || 'Error creating JSON file download',
      };
    }
  }

  public static async evaluateImportedPredictions(payload: any): Promise<{
    success: boolean;
    summary?: {
      totalImported: number;
      evaluatedCount: number;
      pendingCount: number;
      wonCount: number;
      lostCount: number;
      voidCount?: number;
      accuracy: number;
      homePicksCount: number;
      drawPicksCount: number;
      awayPicksCount: number;
    };
    evaluated?: any[];
    error?: string;
  }> {
    const serverData = await this.safeJsonFetch('/api/fixtures/predictions/evaluate-imported', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (serverData && serverData.success) {
      return serverData;
    }
    return {
      success: false,
      error: serverData?.error || 'Failed to evaluate imported predictions',
    };
  }

  public static async getTerminalLogs(filter?: {
    category?: string;
    level?: string;
    search?: string;
    limit?: number;
  }): Promise<TerminalLogEntry[]> {
    const params = new URLSearchParams();
    if (filter?.category) params.set('category', filter.category);
    if (filter?.level) params.set('level', filter.level);
    if (filter?.search) params.set('search', filter.search);
    if (filter?.limit) params.set('limit', String(filter.limit));

    const serverData = await this.safeJsonFetch(`/api/logs?${params.toString()}`);
    if (serverData && serverData.success && Array.isArray(serverData.logs)) {
      return serverData.logs;
    }
    return loggerService.getLogs(filter as any);
  }

  public static async clearTerminalLogs(): Promise<boolean> {
    const res = await this.safeJsonFetch('/api/logs/clear', { method: 'POST' });
    if (res && res.success) {
      loggerService.clearLogs();
      return true;
    }
    loggerService.clearLogs();
    return true;
  }

  public static async recordTerminalLog(entry: {
    level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
    category: 'DATA_FETCH' | 'PREDICTION' | 'SCRAPER' | 'ENGINE' | 'DATABASE';
    source: string;
    message: string;
    details?: any;
  }): Promise<void> {
    loggerService.addLog(entry);
    await this.safeJsonFetch('/api/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    });
  }

  public static async getBets(force = false): Promise<SlipBet[]> {
    if (this.isClientLoadDataBlocked()) {
      return [];
    }
    const now = Date.now();
    if (!force && this.cachedBetsList && (now - this.cachedBetsTime < 2500)) {
      return this.cachedBetsList;
    }
    if (this.inFlightBetsPromise) {
      return this.inFlightBetsPromise;
    }
    this.inFlightBetsPromise = (async () => {
      try {
        const serverData = await this.safeJsonFetch('/api/bets', { cache: 'no-store' });
        if (serverData && serverData.success && Array.isArray(serverData.bets)) {
          this.cachedBetsList = serverData.bets;
          this.cachedBetsTime = Date.now();
          return serverData.bets;
        }
        return this.cachedBetsList || [];
      } finally {
        this.inFlightBetsPromise = null;
      }
    })();
    return this.inFlightBetsPromise;
  }

  public static async saveBet(bet: SlipBet): Promise<{ success: boolean; error?: string }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, error: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    // Invalidate client bets cache
    this.cachedBetsList = null;
    this.cachedBetsTime = 0;
    const serverData = await this.safeJsonFetch('/api/bets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bet),
    });
    if (serverData && serverData.success) {
      return { success: true };
    }
    return { success: false, error: serverData?.error || 'Failed to save bet slip' };
  }

  public static async deleteBet(id: string): Promise<boolean> {
    if (this.isClientLoadDataBlocked()) {
      return false;
    }
    // Invalidate client bets cache
    this.cachedBetsList = null;
    this.cachedBetsTime = 0;
    const res = await this.safeJsonFetch(`/api/bets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    return Boolean(res && res.success);
  }

  public static async getLeagueVolatilities(): Promise<{
    success: boolean;
    sqliteBlocked?: boolean;
    leagues: LeagueVolatilityRecord[];
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, sqliteBlocked: true, leagues: [] };
    }
    const res = await this.safeJsonFetch('/api/settings/volatility');
    if (res && res.success && Array.isArray(res.leagues)) {
      return {
        success: true,
        sqliteBlocked: Boolean(res.sqliteBlocked),
        leagues: res.leagues,
      };
    }
    return { success: false, sqliteBlocked: Boolean(res?.sqliteBlocked), leagues: [] };
  }

  public static async calibrateLeagueVolatilities(): Promise<{
    success: boolean;
    globalLogLoss?: number;
    totalLeagues?: number;
    calibratedCount?: number;
    fallbackCount?: number;
    leagues?: LeagueVolatilityRecord[];
    error?: string;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, error: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const res = await this.safeJsonFetch('/api/settings/volatility/calibrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (res && res.success) {
      return res;
    }
    return {
      success: false,
      error: res?.error || 'Failed to calibrate league volatility',
    };
  }

  public static async suggestTeams(
    query: string,
    limit = 8,
    options?: { signal?: AbortSignal }
  ): Promise<TeamSuggestionsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return { success: true, teams: [], sqliteBlocked: true };
    }

    const q = (query || '').trim();
    const urlParams = new URLSearchParams();
    if (q) urlParams.set('q', q);
    urlParams.set('limit', String(limit));

    try {
      const res = await fetch(`/api/fixtures/teams/suggest?${urlParams.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders({ Accept: 'application/json' }),
        signal: options?.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as TeamSuggestionsResponse;
        if (data?.sqliteBlocked) {
          return { success: true, teams: [], sqliteBlocked: true };
        }
        if (data && data.success && Array.isArray(data.teams)) {
          return data;
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn('[EngineService] Notice suggesting teams:', err?.message);
      }
    }

    return { success: false, teams: [] };
  }

  public static async getCalibrationStats(force = false): Promise<{
    success: boolean;
    sqliteBlocked?: boolean;
    calibration?: {
      settledAudit?: {
        totalSettled?: number;
        totalPredictions?: number;
        settledCount?: number;
        overallHitRate?: number;
        gatedActionableHitRate?: number;
        gatedActionableCount?: number;
        tipPerformance?: {
          overallCount: number;
          overallWon: number;
          overallHitRate: number;
          gatedTipPerformance?: {
            actionableCount: number;
            actionableWon: number;
            actionableHitRate: number;
            eliteCount: number;
            eliteWon: number;
            eliteHitRate: number;
            abstainedCount: number;
            coverageRate: number;
          };
        };
        valueAndClv?: {
          oddsCoverageCount: number;
          clvSampleCount: number;
          avgHomeClvPct: number;
          beatClosingLineRate: number;
          tipWithOddsCount: number;
          tipFlatRoiPct: number;
          bestValueCount: number;
          bestValueWon: number;
          bestValueAvgEdge: number;
          bestValueFlatRoiPct: number;
        };
      };
      latestWalkForward?: {
        modelVersion: string;
        matchesEvaluated: number;
        createdAt: string;
        summary?: {
          oneX2?: { logLoss: number; brierScore?: number; brier?: number; ece: number; hitRate: number };
          tipPerformance?: { overallCount: number; overallWon: number; overallHitRate: number };
          tipMarket?: { total: number; hits: number; hitRate: number };
          leagueRulesImpact?: {
            baselineTipHitRate: number;
            ruleTipHitRate: number;
            tipHitDeltaPct: number;
            baselineActionableCount: number;
            ruleActionableCount: number;
            baselineActionableHitRate: number;
            ruleActionableHitRate: number;
            baselineOneX2LogLoss: number;
            ruleOneX2LogLoss: number;
            baselineEce: number;
            ruleEce: number;
          };
        };
      } | null;
      leagueRules?: LeagueRuleProfile[];
    } | null;
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, sqliteBlocked: true, calibration: null };
    }
    const now = Date.now();
    if (!force && this.cachedCalibrationData && (now - this.cachedCalibrationTime < 15000)) {
      return this.cachedCalibrationData;
    }
    if (this.inFlightCalibrationPromise) {
      return this.inFlightCalibrationPromise;
    }
    this.inFlightCalibrationPromise = (async () => {
      try {
        const res = await this.safeJsonFetch('/api/stats/calibration');
        if (res && res.success) {
          this.cachedCalibrationData = res;
          this.cachedCalibrationTime = Date.now();
          return res;
        }
        return this.cachedCalibrationData || { success: false, sqliteBlocked: Boolean(res?.sqliteBlocked), calibration: null };
      } finally {
        this.inFlightCalibrationPromise = null;
      }
    })();
    return this.inFlightCalibrationPromise;
  }

  public static async recomputeLeagueRules(): Promise<{
    success: boolean;
    sqliteBlocked?: boolean;
    count?: number;
    leagueRules?: LeagueRuleProfile[];
  }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, sqliteBlocked: true, leagueRules: [] };
    }
    // Invalidate cached calibration data
    this.cachedCalibrationData = null;
    this.cachedCalibrationTime = 0;
    const res = await this.safeJsonFetch('/api/stats/league-rules/recompute', { method: 'POST' });
    if (res && res.success) {
      return res;
    }
    return { success: false, sqliteBlocked: Boolean(res?.sqliteBlocked), leagueRules: [] };
  }

  public static async exportHistoricalEvaluation(params: {
    format: 'json' | 'csv' | 'sqlite';
    mode: 'database' | 'imported';
    scope: 'filtered' | 'all';
    selections?: Array<{
      fixtureId: string;
      pickKey?: string;
      pickName?: string;
      pickCategory?: string;
      pickProb?: number;
      outcomeState?: 'WON' | 'LOST' | 'VOID' | 'PENDING';
    }>;
    importedItems?: any[];
    importedFileName?: string;
    filterSummary?: {
      marketCategory?: string;
      specificMarket?: string;
      selectedLeague?: string;
      searchQuery?: string;
      dateFilter?: string;
      probFilter?: string;
      outcomeFilter?: string;
      sortMode?: string;
    };
  }): Promise<{
    success: boolean;
    count?: number;
    filename?: string;
    format?: 'json' | 'csv' | 'sqlite';
    sqliteBlocked?: boolean;
    error?: string;
  }> {
    if (params.mode === 'database' && this.isClientLoadDataBlocked()) {
      return {
        success: false,
        sqliteBlocked: true,
        error: 'Load Data is switched OFF. Turn on Load Data to export database history.',
      };
    }
    try {
      const res = await fetch('/api/fixtures/history/export', {
        method: 'POST',
        credentials: 'include',
        headers: buildClientAuthHeaders({
          'Content-Type': 'application/json',
          Accept: '*/*',
        }),
        body: JSON.stringify(params),
      });

      if (!res.ok) {
        let errJson: any = null;
        try {
          errJson = await res.json();
        } catch {}
        return {
          success: false,
          sqliteBlocked: Boolean(errJson?.sqliteBlocked),
          error: errJson?.error || `Export failed (HTTP ${res.status})`,
        };
      }

      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const filenameMatch = disposition.match(/filename="?([A-Za-z0-9_.-]+)"?/);
      const ext = params.format === 'sqlite' ? 'db' : params.format;
      const fallbackName = `apex_history_evaluation_${new Date().toISOString().slice(0, 10)}.${ext}`;
      const filename = filenameMatch?.[1] || fallbackName;
      const countHeader = res.headers.get('X-Export-Count');
      const count = countHeader ? parseInt(countHeader, 10) : undefined;

      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);

      return {
        success: true,
        count: Number.isFinite(count) ? count : undefined,
        filename,
        format: params.format,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Failed to export historical evaluation',
      };
    }
  }

  public static async getPublicPerformanceSummary(): Promise<PublicPerformanceSummary | null> {
    const res = await this.safeJsonFetch('/api/public/performance-summary', { cache: 'no-store' });
    if (res && res.success && res.summary) {
      return res.summary as PublicPerformanceSummary;
    }
    return null;
  }

  public static async getAccountBootstrapStatus(): Promise<{
    needsAdminBootstrap: boolean;
    totalUsers: number;
  }> {
    const res = await this.safeJsonFetch('/api/account/bootstrap-status', { cache: 'no-store' });
    return {
      needsAdminBootstrap: Boolean(res?.needsAdminBootstrap),
      totalUsers: Number(res?.totalUsers || 0),
    };
  }

  public static async getAccountPreferences(): Promise<{
    colorTheme?: string;
    favoriteLeagues?: FavoriteLeagueEntry[];
  } | null> {
    const res = await this.safeJsonFetch('/api/account/preferences', { cache: 'no-store' });
    if (res && res.success && res.preferences) {
      return res.preferences;
    }
    return null;
  }

  public static async saveAccountPreferences(prefs: {
    colorTheme?: string;
    favoriteLeagues?: FavoriteLeagueEntry[];
  }): Promise<boolean> {
    const res = await this.safeJsonFetch('/api/account/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
    });
    return Boolean(res?.success);
  }

  public static async requestEmailVerificationCode(email: string): Promise<{
    success: boolean;
    message?: string;
    error?: string;
  }> {
    const res = await this.safeJsonFetch('/api/account/verification/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (res && res.success) {
      return { success: true, message: res.message };
    }
    return {
      success: false,
      error: res?.error || 'Failed to send verification code.',
    };
  }

  public static async verifyEmailCode(
    email: string,
    code: string
  ): Promise<{ success: boolean; verified?: boolean; error?: string }> {
    const res = await this.safeJsonFetch('/api/account/verification/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code }),
    });
    if (res && res.success && res.verified) {
      return { success: true, verified: true };
    }
    return {
      success: false,
      verified: false,
      error: res?.error || 'Invalid or expired verification code.',
    };
  }

  // ==========================================
  // BROWSER-STORED SQLITE PERSISTENCE
  // ==========================================

  public static async saveDatabaseToBrowser(options?: { quiet?: boolean }): Promise<{
    success: boolean;
    metadata?: BrowserSqliteMetadata;
    error?: string;
  }> {
    return BrowserDbSyncService.saveServerDbToBrowser(options);
  }

  public static async restoreDatabaseFromBrowser(): Promise<{
    success: boolean;
    message?: string;
    stats?: any;
    error?: string;
  }> {
    return BrowserDbSyncService.restoreBrowserDbToServer();
  }

  public static async getBrowserDatabaseMetadata(): Promise<BrowserSqliteMetadata | null> {
    return BrowserDbSyncService.getStoredMetadata();
  }

  public static async downloadDatabaseFile(): Promise<void> {
    return BrowserDbSyncService.downloadDbFile();
  }

  public static async importDatabaseFile(file: File): Promise<{
    success: boolean;
    message?: string;
    error?: string;
  }> {
    return BrowserDbSyncService.importDbFile(file);
  }

  public static async autoSyncDatabase(callbacks?: {
    onRestored?: (msg: string) => void;
    onSaved?: (msg: string) => void;
  }): Promise<{
    action: 'RESTORED' | 'SAVED' | 'UP_TO_DATE' | 'NONE';
    details?: string;
  }> {
    return BrowserDbSyncService.autoSyncOnStartup(callbacks);
  }
}
