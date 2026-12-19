import {
  Fixture,
  FixturesQueryResponse,
  FeaturedTipsResponse,
  FeaturedTipsEvaluationResponse,
  LiveFixturesResponse,
  LeagueOptionDTO,
  LeagueGroupDTO,
  LeaguePerformanceRankingsResponse,
  PersistedLeaguePerformanceRecord,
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
  TeamProfileDTO,
  TeamProfileResponse,
  PublicPerformanceSummary,
  FavoriteLeagueEntry,
  ValueEdgeEvaluationResponse,
} from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import { loggerService, TerminalLogEntry } from './loggerService.js';
import { ClientCache, wipeAllBrowserIndexedDbs } from '../core/clientCache.js';
import { buildFavoriteFilterTokens, getFavoriteLeagues } from '../core/favoriteLeagues.js';
import { buildClientAuthHeaders, clearInMemoryAuthToken } from '../lib/authClient.js';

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
          MEGA_50_200: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA_200_400: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA_400_800: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA_800_2000: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        },
      },
      accumulators: [],
      legs: [],
    };
  }

  private static buildBlockedValueEdgeEvaluation(): ValueEdgeEvaluationResponse {
    const emptyTier = {
      total: 0,
      settled: 0,
      won: 0,
      lost: 0,
      voidCount: 0,
      pending: 0,
      winRate: 0,
      flatRoiPct: 0,
      avgEvEdge: 0,
      avgOdds: 0,
    };
    return {
      success: false,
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
          STRONG: { ...emptyTier },
          MODERATE: { ...emptyTier },
          SLIGHT: { ...emptyTier },
        },
        byCategory: [],
      },
      recommendations: [],
    };
  }

  private static inFlightGetRequests = new Map<string, Promise<any>>();
  private static inFlightBetsPromise: Promise<SlipBet[]> | null = null;
  private static cachedBetsList: SlipBet[] | null = null;
  private static cachedBetsTime = 0;
  private static inFlightCalibrationPromise: Promise<any> | null = null;
  private static cachedCalibrationData: any = null;
  private static cachedCalibrationTime = 0;
  private static inFlightLeaguesCatalogPromise: Promise<LeagueOptionDTO[]> | null = null;
  private static inFlightFeaturedTipsPromise: Promise<FeaturedTipsResponse> | null = null;
  private static inFlightLiveScoresPromise: Promise<LiveScore[]> | null = null;
  private static inFlightLiveFixturesPromises = new Map<string, Promise<LiveFixturesResponse>>();
  private static inFlightMatchDetailPromises = new Map<string, Promise<Fixture | null>>();
  private static inFlightHistoryPromises = new Map<string, Promise<any>>();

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
      params?.dateFilter || 'TODAY',
      params?.startDate || '',
      params?.endDate || '',
      (params?.search || '').trim().toLowerCase(),
      params?.sortBy || 'DEFAULT',
      params?.marketFilter || 'MOST_LIKELY',
      popularKey,
    ].join('_');
  }

  public static getCachedQueryFixturesSnapshotSync(params?: {
    league?: string;
    favLeagues?: string[];
    dateFilter?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
  }): FixturesQueryResponse | null {
    if (this.isClientLoadDataBlocked()) return null;
    const resolvedFavLeagues =
      params?.league === 'FAVORITES'
        ? (params.favLeagues ?? buildFavoriteFilterTokens())
        : undefined;
    const cacheKey = this.buildQueryFixturesCacheKey({
      ...params,
      favLeagues: resolvedFavLeagues,
    });
    return ClientCache.getCachedQueryResponseSync(cacheKey)?.data || null;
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
        resolvedDateFilter: params?.dateFilter || 'TODAY',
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
    const cached = await ClientCache.getCachedQueryResponse(cacheKey);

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
        cache: options?.forceRefresh ? 'no-store' : 'no-cache',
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
            return serverData;
          }
          if (serverData && serverData.success && Array.isArray(serverData.fixtures)) {
            const etag = res.headers.get('ETag') || undefined;
            void ClientCache.setCachedQueryResponse(cacheKey, serverData, etag);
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

    return {
      success: false,
      provider: 'FLASHSCORE',
      count: 0,
      totalDatabaseCount: 0,
      resolvedDateFilter: params?.dateFilter || 'TODAY',
      fixtures: [],
      groups: [],
    };
  }

  public static getCachedFeaturedTipsSnapshotSync(): FeaturedTipsResponse | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedFeaturedTipsSync()?.data || null;
  }

  public static async getFeaturedTips(forceRefresh = false): Promise<FeaturedTipsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return { success: true, count: 0, totalOdds: 1.0, tips: [], accumulators: [], sqliteBlocked: true };
    }

    if (!forceRefresh && this.inFlightFeaturedTipsPromise) {
      return this.inFlightFeaturedTipsPromise;
    }

    const requestPromise = (async () => {
      const cached = await ClientCache.getCachedFeaturedTips();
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
          cache: forceRefresh ? 'no-store' : 'no-cache',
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
    })();

    if (!forceRefresh) {
      this.inFlightFeaturedTipsPromise = requestPromise.finally(() => {
        if (this.inFlightFeaturedTipsPromise === requestPromise) {
          this.inFlightFeaturedTipsPromise = null;
        }
      });
      return this.inFlightFeaturedTipsPromise;
    }

    return requestPromise;
  }

  public static async getFeaturedTipsEvaluation(
    forceRefresh = false
  ): Promise<FeaturedTipsEvaluationResponse> {
    if (this.isClientLoadDataBlocked()) {
      return this.buildBlockedFeaturedTipsEvaluation();
    }

    const cached = await ClientCache.getCachedFeaturedTipsEvaluation();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!forceRefresh && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const url = forceRefresh
      ? '/api/fixtures/featured-tips/evaluation?force=1'
      : '/api/fixtures/featured-tips/evaluation';

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 12_000) : null;
    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
        cache: forceRefresh ? 'no-store' : 'no-cache',
        signal: controller?.signal,
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = await res.json();
        if (data?.sqliteBlocked) {
          void ClientCache.clearDynamicData();
          return { ...this.buildBlockedFeaturedTipsEvaluation(), ...data, success: true, sqliteBlocked: true };
        }
        if (data && data.success && data.summary) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedFeaturedTipsEvaluation(data as FeaturedTipsEvaluationResponse, etag);
          return data as FeaturedTipsEvaluationResponse;
        }
      }
    } catch {} finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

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
          MEGA_50_200: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA_200_400: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA_400_800: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          MEGA_800_2000: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        },
      },
      accumulators: [],
      legs: [],
    };
  }

  public static getCachedFeaturedTipsEvaluationSnapshotSync(): FeaturedTipsEvaluationResponse | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedFeaturedTipsEvaluationSync()?.data || null;
  }

  public static async getCachedFeaturedTipsEvaluationSnapshot(): Promise<FeaturedTipsEvaluationResponse | null> {
    const cached = await ClientCache.getCachedFeaturedTipsEvaluation();
    return cached?.data || null;
  }

  public static getCachedValueEdgeEvaluationSnapshotSync(): ValueEdgeEvaluationResponse | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedValueEdgeEvaluationSync()?.data || null;
  }

  public static async getCachedValueEdgeEvaluationSnapshot(): Promise<ValueEdgeEvaluationResponse | null> {
    const cached = await ClientCache.getCachedValueEdgeEvaluation();
    return cached?.data || null;
  }

  public static async getValueEdgeEvaluation(
    forceRefreshOrFilters?:
      | boolean
      | {
          tier?: string;
          onlyBestValue?: boolean;
          category?: string;
          status?: string;
          search?: string;
          sortBy?: string;
        },
    forceRefreshArg = false
  ): Promise<ValueEdgeEvaluationResponse> {
    const forceRefresh =
      typeof forceRefreshOrFilters === 'boolean' ? forceRefreshOrFilters : forceRefreshArg;
    const filters =
      typeof forceRefreshOrFilters === 'object' && forceRefreshOrFilters !== null
        ? forceRefreshOrFilters
        : undefined;

    if (this.isClientLoadDataBlocked()) {
      return this.buildBlockedValueEdgeEvaluation();
    }

    const cached = await ClientCache.getCachedValueEdgeEvaluation();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!forceRefresh && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const query = new URLSearchParams();
    if (forceRefresh) query.set('force', '1');
    if (filters?.tier && filters.tier !== 'ALL') query.set('tier', filters.tier);
    if (filters?.onlyBestValue) query.set('onlyBestValue', '1');
    if (filters?.category && filters.category !== 'ALL') query.set('category', filters.category);
    if (filters?.status && filters.status !== 'ALL') query.set('status', filters.status);
    if (filters?.search) query.set('search', filters.search);
    if (filters?.sortBy) query.set('sortBy', filters.sortBy);

    const queryString = query.toString();
    const url = `/api/fixtures/value-bets/evaluation${queryString ? `?${queryString}` : ''}`;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 12_000) : null;
    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders(headers),
        cache: forceRefresh ? 'no-store' : 'no-cache',
        signal: controller?.signal,
      });
      if (res.status === 304 && cached?.data) {
        return cached.data;
      }
      if (res.ok) {
        const data = await res.json();
        if (data?.sqliteBlocked) {
          void ClientCache.clearDynamicData();
          return { ...this.buildBlockedValueEdgeEvaluation(), ...data, success: true, sqliteBlocked: true };
        }
        if (data && data.success && data.summary) {
          const etag = res.headers.get('ETag') || undefined;
          void ClientCache.setCachedValueEdgeEvaluation(data as ValueEdgeEvaluationResponse, etag);
          return data as ValueEdgeEvaluationResponse;
        }
      }
    } catch {} finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    if (cached?.data) {
      return cached.data;
    }

    return this.buildBlockedValueEdgeEvaluation();
  }

  public static async reconcileValueEdgeOutcomes(): Promise<ValueEdgeEvaluationResponse> {
    if (this.isClientLoadDataBlocked()) {
      return this.buildBlockedValueEdgeEvaluation();
    }
    try {
      await fetch('/api/fixtures/value-bets/reconcile', {
        method: 'POST',
        credentials: 'include',
        headers: buildClientAuthHeaders({ 'Content-Type': 'application/json' }),
      });
    } catch {}
    return this.getValueEdgeEvaluation(true);
  }

  public static getCachedLeaguesCatalogSnapshotSync(): LeagueOptionDTO[] | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedLeaguesSync()?.data || null;
  }

  public static async getLeaguesCatalog(forceRefresh = false): Promise<LeagueOptionDTO[]> {
    if (this.isClientLoadDataBlocked()) {
      return [];
    }

    if (!forceRefresh && this.inFlightLeaguesCatalogPromise) {
      return this.inFlightLeaguesCatalogPromise;
    }

    const requestPromise = (async () => {
      const cached = await ClientCache.getCachedLeagues();
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cached?.etag && !forceRefresh) {
        headers['If-None-Match'] = cached.etag;
      }

      try {
        const res = await fetch('/api/fixtures/leagues', {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders(headers),
          cache: forceRefresh ? 'no-store' : 'no-cache',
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
    })();

    if (!forceRefresh) {
      this.inFlightLeaguesCatalogPromise = requestPromise.finally(() => {
        if (this.inFlightLeaguesCatalogPromise === requestPromise) {
          this.inFlightLeaguesCatalogPromise = null;
        }
      });
      return this.inFlightLeaguesCatalogPromise;
    }

    return requestPromise;
  }

  public static getCachedStandingsCatalogSnapshotSync(): { syncedCount: number; leagues: StandingsCatalogItem[] } | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedStandingsCatalogSync()?.data || null;
  }

  public static async getStandingsCatalog(forceRefresh = false): Promise<{ syncedCount: number; leagues: StandingsCatalogItem[] }> {
    if (this.isClientLoadDataBlocked()) {
      return { syncedCount: 0, leagues: [] };
    }
    const cached = ClientCache.getCachedStandingsCatalogSync();
    const serverData = await this.safeJsonFetch('/api/fixtures/standings/catalog', forceRefresh ? { cache: 'no-store' } : undefined);
    if (serverData?.sqliteBlocked) {
      return { syncedCount: 0, leagues: [] };
    }
    if (serverData && serverData.success && Array.isArray(serverData.leagues)) {
      const result = {
        syncedCount: serverData.syncedCount ?? serverData.leagues.filter((l: StandingsCatalogItem) => l.hasStandings).length,
        leagues: serverData.leagues,
      };
      ClientCache.setCachedStandingsCatalog(result);
      return result;
    }
    return cached?.data || { syncedCount: 0, leagues: [] };
  }

  private static buildLeagueStandingsCacheKey(
    leagueCode: string,
    context?: {
      leagueUrl?: string;
      leagueName?: string;
      homeTeam?: string;
      awayTeam?: string;
    }
  ): string {
    const cleanCode = (leagueCode || 'england_premier_league').trim().toLowerCase();
    return [
      'standings',
      cleanCode,
      (context?.leagueUrl || '').trim(),
      (context?.leagueName || '').trim().toLowerCase(),
      (context?.homeTeam || '').trim().toLowerCase(),
      (context?.awayTeam || '').trim().toLowerCase(),
    ].join('|');
  }

  public static getCachedLeagueStandingsSnapshotSync(
    leagueCode: string,
    context?: {
      leagueUrl?: string;
      leagueName?: string;
      homeTeam?: string;
      awayTeam?: string;
    }
  ): LeagueStandingTable | null {
    if (this.isClientLoadDataBlocked()) return null;
    const key = this.buildLeagueStandingsCacheKey(leagueCode, context);
    return ClientCache.getCachedLeagueStandingsSync(key)?.data || null;
  }

  public static async getLeagueStandings(
    leagueCode: string,
    context?: {
      leagueUrl?: string;
      leagueName?: string;
      homeTeam?: string;
      awayTeam?: string;
      forceRefresh?: boolean;
    }
  ): Promise<LeagueStandingTable | null> {
    if (this.isClientLoadDataBlocked()) {
      return null;
    }
    const cleanCode = (leagueCode || 'england_premier_league').trim();
    const cacheKey = this.buildLeagueStandingsCacheKey(cleanCode, context);
    const cached = ClientCache.getCachedLeagueStandingsSync(cacheKey);
    const params = new URLSearchParams();
    if (context?.leagueUrl) params.set('leagueUrl', context.leagueUrl);
    if (context?.leagueName) params.set('leagueName', context.leagueName);
    if (context?.homeTeam) params.set('homeTeam', context.homeTeam);
    if (context?.awayTeam) params.set('awayTeam', context.awayTeam);
    const qs = params.toString();
    const url = `/api/fixtures/standings/${encodeURIComponent(cleanCode)}${qs ? `?${qs}` : ''}`;
    const serverData = await this.safeJsonFetch(url, context?.forceRefresh ? { cache: 'no-store' } : undefined);
    if (serverData?.sqliteBlocked) {
      return null;
    }
    if (serverData && serverData.success && serverData.standings) {
      const table = serverData.standings as LeagueStandingTable;
      ClientCache.setCachedLeagueStandings(cacheKey, table);
      return table;
    }
    return cached?.data || null;
  }

  public static async getSettings(): Promise<EngineSettings> {
    if (this.isClientLoadDataBlocked()) {
      return { ...localSettings };
    }

    const serverData = await this.safeJsonFetch('/api/settings');
    if (serverData && serverData.success && serverData.settings) {
      localSettings = serverData.settings;
      if (!serverData.sqliteBlocked) {
        void ClientCache.setCachedSettings(serverData.settings);
      }
      return serverData.settings;
    }

    // Fallback to IndexedDB cached settings only when Server SQLite is unreachable
    const cached = await ClientCache.getCachedSettings();
    if (cached) {
      localSettings = cached;
      return cached;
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

  public static async getStorageStats(): Promise<{
    success: boolean;
    report?: {
      dbMB: number;
      walMB: number;
      reclaimableMB: number;
      fragmentationPct: number;
      indexCount: number;
      mmapMB: number;
      cacheMB: number;
      totalPreservedRows: number;
      autoOptimizeEnabled: boolean;
      journalMode?: string;
      sizeMB?: number;
      tableCounts?: Record<string, number>;
      lastMaintenance?: {
        ranAt: string;
        mode: string;
        sizeBeforeMB: number;
        sizeAfterMB: number;
        walBeforeMB: number;
        walAfterMB: number;
        reclaimedMB: number;
        rowsDeleted: number;
        analyzed: boolean;
        vacuumed: boolean;
        durationMs: number;
      } | null;
    };
    error?: string;
  } | null> {
    const serverData = await this.safeJsonFetch('/api/settings/storage-stats', { cache: 'no-store' });
    if (serverData && serverData.success) return serverData;
    return null;
  }

  public static async setAutoOptimizeDb(enabled: boolean): Promise<{
    success: boolean;
    autoOptimizeEnabled?: boolean;
    report?: any;
    error?: string;
  }> {
    const serverData = await this.safeJsonFetch('/api/settings/storage-auto-optimize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (serverData && serverData.success) return serverData;
    return {
      success: false,
      error: serverData?.error || 'Failed to update auto-optimize setting.',
    };
  }

  public static async optimizeDatabase(options?: { forceVacuum?: boolean }): Promise<{
    success: boolean;
    mode?: string;
    sizeBeforeMB?: number;
    sizeAfterMB?: number;
    walBeforeMB?: number;
    walAfterMB?: number;
    reclaimedMB?: number;
    rowsDeleted?: number;
    analyzed?: boolean;
    vacuumed?: boolean;
    durationMs?: number;
    report?: any;
    error?: string;
  }> {
    const serverData = await this.safeJsonFetch('/api/settings/storage-compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceVacuum: Boolean(options?.forceVacuum) }),
    });
    if (serverData && serverData.success) return serverData;
    return {
      success: false,
      error: serverData?.error || 'Failed to optimize database.',
    };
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

  private static readonly ACTIVE_SYNC_JOB_STORAGE_KEY = 'apex_active_sync_job_id';

  public static persistActiveJobId(jobId: string | null): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      if (jobId && jobId.trim()) {
        window.localStorage.setItem(this.ACTIVE_SYNC_JOB_STORAGE_KEY, jobId.trim());
      } else {
        window.localStorage.removeItem(this.ACTIVE_SYNC_JOB_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota or private-browsing errors
    }
  }

  public static getPersistedActiveJobId(): string | null {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    try {
      const val = window.localStorage.getItem(this.ACTIVE_SYNC_JOB_STORAGE_KEY);
      return val && val.trim() ? val.trim() : null;
    } catch {
      return null;
    }
  }

  private static async fetchSyncJobEndpoint(
    url: string,
    callerSignal?: AbortSignal
  ): Promise<
    | { kind: 'OK'; job: any | null }
    | { kind: 'NOT_FOUND' }
    | { kind: 'AUTH_ERROR'; status: number }
    | { kind: 'ABORTED' }
    | { kind: 'TRANSIENT_ERROR'; status?: number; offline: boolean; error: string }
  > {
    if (callerSignal?.aborted) {
      return { kind: 'ABORTED' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { kind: 'TRANSIENT_ERROR', offline: true, error: 'Browser is offline' };
    }

    const reqController = new AbortController();
    const timeoutId = setTimeout(() => reqController.abort(), 12_000);
    let onCallerAbort: (() => void) | null = null;
    if (callerSignal) {
      onCallerAbort = () => reqController.abort();
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    try {
      const fetchHeaders = buildClientAuthHeaders();
      fetchHeaders['Accept'] = 'application/json';

      const res = await fetch(url, {
        cache: 'no-store',
        credentials: 'include',
        headers: fetchHeaders,
        signal: reqController.signal,
      });

      const contentType = res.headers.get('content-type') || '';

      if (
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504 ||
        res.status === 520 ||
        res.status === 521 ||
        res.status === 522 ||
        res.status === 524 ||
        res.status === 429
      ) {
        return {
          kind: 'TRANSIENT_ERROR',
          status: res.status,
          offline: false,
          error: `Server temporarily unavailable (HTTP ${res.status})`,
        };
      }

      if (res.status === 401 || res.status === 403) {
        if (res.status === 401) clearInMemoryAuthToken();
        return { kind: 'AUTH_ERROR', status: res.status };
      }

      const text = await res.text().catch(() => '');
      const isHtml = contentType.includes('text/html') || text.trim().startsWith('<');

      if (res.status === 404) {
        if (!isHtml && text) {
          try {
            const parsed404 = JSON.parse(text);
            if (parsed404 && (parsed404.notFound === true || parsed404.error === 'Sync job not found' || parsed404.success === false)) {
              return { kind: 'NOT_FOUND' };
            }
          } catch {}
        }
        return {
          kind: 'TRANSIENT_ERROR',
          status: 404,
          offline: false,
          error: 'Endpoint temporarily unavailable while server reconnects',
        };
      }

      if (!res.ok) {
        return {
          kind: 'TRANSIENT_ERROR',
          status: res.status,
          offline: false,
          error: `HTTP ${res.status}`,
        };
      }

      if (!text || text.trim() === '' || isHtml) {
        return {
          kind: 'TRANSIENT_ERROR',
          status: res.status,
          offline: false,
          error: 'Waiting for valid JSON job response',
        };
      }

      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.success) {
          return { kind: 'OK', job: parsed.job ?? null };
        }
        return { kind: 'NOT_FOUND' };
      } catch {
        return {
          kind: 'TRANSIENT_ERROR',
          status: res.status,
          offline: false,
          error: 'Malformed JSON response while reconnecting',
        };
      }
    } catch (err: any) {
      if (callerSignal?.aborted) {
        return { kind: 'ABORTED' };
      }
      const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      return {
        kind: 'TRANSIENT_ERROR',
        offline: isOffline,
        error: err?.message || (isOffline ? 'Network connection offline' : 'Connection lost'),
      };
    } finally {
      clearTimeout(timeoutId);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  private static waitForPollOrReconnect(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        if (typeof window !== 'undefined' && onOnline) {
          window.removeEventListener('online', onOnline);
        }
        if (typeof document !== 'undefined' && onVisible) {
          document.removeEventListener('visibilitychange', onVisible);
        }
        resolve();
      };

      const timer = setTimeout(done, delayMs);
      const onAbort = signal ? () => done() : null;
      if (signal && onAbort) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const onOnline = typeof window !== 'undefined' ? () => done() : null;
      if (typeof window !== 'undefined' && onOnline) {
        window.addEventListener('online', onOnline, { once: true });
      }
      const onVisible =
        typeof document !== 'undefined'
          ? () => {
              if (document.visibilityState === 'visible') done();
            }
          : null;
      if (typeof document !== 'undefined' && onVisible) {
        document.addEventListener('visibilitychange', onVisible);
      }
    });
  }

  public static async pollBackgroundJob(
    jobId: string,
    options?: {
      onProgress?: (job: any) => void;
      signal?: AbortSignal;
      pollIntervalMs?: number;
      inactivityTimeoutMs?: number;
      maxDurationMs?: number;
      initialJob?: any;
    }
  ): Promise<{ success: boolean; job?: any; error?: string; cancelled?: boolean }> {
    const pollIntervalMs = options?.pollIntervalMs ?? 800;
    const inactivityTimeoutMs = options?.inactivityTimeoutMs ?? 150_000;
    const maxDurationMs = options?.maxDurationMs ?? 16 * 60 * 1000;

    this.persistActiveJobId(jobId);

    let lastKnownJob: any | null = options?.initialJob ?? null;
    let lastActivityAt = Date.now();
    let connectedElapsedMs = 0;
    let lastConnectedCheckAt = Date.now();
    let lastSignature = '';
    let consecutiveNotFound = 0;
    let consecutiveAuthErrors = 0;
    let reconnectAttempt = 0;
    let nextDelayMs = pollIntervalMs;

    while (true) {
      if (options?.signal?.aborted) {
        return { success: false, cancelled: true, error: 'Process cancelled by user.' };
      }

      await this.waitForPollOrReconnect(nextDelayMs, options?.signal);

      if (options?.signal?.aborted) {
        return { success: false, cancelled: true, error: 'Process cancelled by user.' };
      }

      const now = Date.now();
      let statusRes = await this.fetchSyncJobEndpoint(
        `/api/providers/sync/status/${encodeURIComponent(jobId)}`,
        options?.signal
      );

      if (statusRes.kind === 'ABORTED' || options?.signal?.aborted) {
        return { success: false, cancelled: true, error: 'Process cancelled by user.' };
      }

      // If explicit JSON 404, verify against /active endpoint in case job state is transitioning
      if (statusRes.kind === 'NOT_FOUND') {
        const activeRes = await this.fetchSyncJobEndpoint('/api/providers/sync/active', options?.signal);
        if (activeRes.kind === 'ABORTED') {
          return { success: false, cancelled: true, error: 'Process cancelled by user.' };
        }
        if (activeRes.kind === 'TRANSIENT_ERROR') {
          statusRes = activeRes;
        } else if (activeRes.kind === 'OK' && activeRes.job && activeRes.job.id === jobId) {
          statusRes = { kind: 'OK', job: activeRes.job };
        }
      }

      if (statusRes.kind === 'TRANSIENT_ERROR') {
        reconnectAttempt++;
        consecutiveAuthErrors = 0;
        // Pause stall & elapsed duration clocks while connection is lost so recovery never kills healthy jobs
        lastActivityAt = now;
        lastConnectedCheckAt = now;
        nextDelayMs = Math.min(8000, Math.round(pollIntervalMs * Math.pow(1.45, Math.min(reconnectAttempt, 6))));

        if (options?.onProgress) {
          const base = lastKnownJob || {
            id: jobId,
            status: 'RUNNING',
            progress: 10,
            stepIndex: 1,
            totalSteps: 3,
            matchesCount: 0,
            upcomingCount: 0,
            predictionsCount: 0,
            historicalPredictionsCount: 0,
            livePredictionsCount: 0,
            startTime: now,
            lastUpdatedAt: now,
            currentStep: 'Waiting to reconnect to background server job...',
          };
          options.onProgress({
            ...base,
            connectionLost: true,
            offline: statusRes.offline,
            reconnectAttempt,
            connectionStatusMessage: statusRes.offline
              ? 'Data connection lost — waiting to reconnect to background server job...'
              : `Connection interrupted — reconnecting to server job (attempt ${reconnectAttempt})...`,
          });
        }
        continue;
      }

      if (statusRes.kind === 'AUTH_ERROR') {
        consecutiveAuthErrors++;
        lastActivityAt = now;
        lastConnectedCheckAt = now;
        nextDelayMs = Math.min(5000, pollIntervalMs * 2);
        if (consecutiveAuthErrors >= 4) {
          this.persistActiveJobId(null);
          return { success: false, error: 'Session expired while monitoring background job.' };
        }
        continue;
      }

      consecutiveAuthErrors = 0;

      if (statusRes.kind === 'NOT_FOUND') {
        consecutiveNotFound++;
        lastConnectedCheckAt = now;
        nextDelayMs = Math.min(2000, pollIntervalMs * 1.5);
        if (consecutiveNotFound >= 10) {
          this.persistActiveJobId(null);
          const msg = 'Background job state could not be found on server (server may have restarted or job expired).';
          loggerService.addLog({
            level: 'ERROR',
            category: 'DATA_FETCH',
            source: 'EngineService',
            message: msg,
            details: { jobId, consecutiveNotFound },
          });
          return { success: false, error: msg };
        }
        continue;
      }

      // Reachable OK response from server
      const wasDisconnected = reconnectAttempt > 0;
      reconnectAttempt = 0;
      consecutiveNotFound = 0;
      nextDelayMs = pollIntervalMs;

      const job = statusRes.job;
      if (!job) {
        consecutiveNotFound++;
        continue;
      }

      const cleanJob = {
        ...job,
        connectionLost: false,
        offline: false,
        reconnectAttempt: 0,
        connectionStatusMessage: undefined,
      };
      lastKnownJob = cleanJob;

      if (wasDisconnected) {
        lastActivityAt = now;
        lastConnectedCheckAt = now;
      } else {
        connectedElapsedMs += Math.max(0, now - lastConnectedCheckAt);
        lastConnectedCheckAt = now;
      }

      const sig = `${cleanJob.status}|${cleanJob.progress}|${cleanJob.stepIndex}|${cleanJob.matchesCount}|${cleanJob.currentStep}|${cleanJob.lastUpdatedAt || ''}`;
      if (sig !== lastSignature) {
        lastSignature = sig;
        lastActivityAt = now;
      } else if (
        now - lastActivityAt > inactivityTimeoutMs &&
        (cleanJob.status === 'RUNNING' || cleanJob.status === 'PENDING')
      ) {
        await this.cancelSyncJob(jobId).catch(() => false);
        this.persistActiveJobId(null);
        const msg = `Background job stalled with no progress update for ${Math.round(inactivityTimeoutMs / 1000)}s.`;
        loggerService.addLog({
          level: 'ERROR',
          category: 'ENGINE',
          source: 'EngineService',
          message: msg,
          details: { jobId, lastStep: cleanJob.currentStep, progress: cleanJob.progress },
        });
        return { success: false, job: cleanJob, error: msg };
      }

      if (
        connectedElapsedMs > maxDurationMs &&
        (cleanJob.status === 'RUNNING' || cleanJob.status === 'PENDING')
      ) {
        await this.cancelSyncJob(jobId).catch(() => false);
        this.persistActiveJobId(null);
        const msg = `Background job timed out after ${Math.round(maxDurationMs / 1000)}s.`;
        loggerService.addLog({
          level: 'ERROR',
          category: 'ENGINE',
          source: 'EngineService',
          message: msg,
          details: { jobId, elapsedMs: connectedElapsedMs },
        });
        return { success: false, job: cleanJob, error: msg };
      }

      if (options?.onProgress) {
        options.onProgress(cleanJob);
      }

      if (cleanJob.status === 'COMPLETED') {
        this.persistActiveJobId(null);
        return { success: true, job: cleanJob };
      }

      if (cleanJob.status === 'CANCELLED') {
        this.persistActiveJobId(null);
        return { success: false, job: cleanJob, cancelled: true, error: cleanJob.error || 'Process cancelled by user.' };
      }

      if (cleanJob.status === 'FAILED') {
        this.persistActiveJobId(null);
        return { success: false, job: cleanJob, error: cleanJob.error || 'Background process failed.' };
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

    // Clear stale client query cache before starting prediction calculation (preserve auth & fallback DB backup)
    await ClientCache.clearDynamicData().catch(() => {});

    let startRes = await this.safeJsonFetch('/api/settings/update-predictions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetData }),
      signal,
    });

    // If POST response was lost or returned 409 because job already started on server, attach to it
    if ((!startRes || !startRes.success || !startRes.jobId) && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, 500));
      const activeJob = await this.getActiveSyncJob().catch(() => null);
      if (activeJob && activeJob.id && activeJob.jobType === 'PREDICTIONS') {
        startRes = { success: true, jobId: activeJob.id, job: activeJob };
      }
    }

    if (!startRes || !startRes.success || !startRes.jobId) {
      return {
        success: false,
        cancelled: signal?.aborted,
        error: startRes?.error || (signal?.aborted ? 'Cancelled by user.' : 'Failed to start prediction update process'),
      };
    }

    const jobId = startRes.jobId;
    this.persistActiveJobId(jobId);
    if (startRes.job && onProgress) {
      onProgress(startRes.job);
    }

    const pollRes = await this.pollBackgroundJob(jobId, {
      onProgress,
      signal,
      pollIntervalMs: 800,
      inactivityTimeoutMs: 150_000,
      maxDurationMs: 16 * 60 * 1000,
      initialJob: startRes.job,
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
      this.persistActiveJobId(res.jobId);
      return res;
    }
    if (!signal?.aborted) {
      await new Promise((r) => setTimeout(r, 500));
      const activeJob = await this.getActiveSyncJob().catch(() => null);
      if (activeJob && activeJob.id && activeJob.jobType === 'FULL') {
        this.persistActiveJobId(activeJob.id);
        return { success: true, jobId: activeJob.id, job: activeJob };
      }
    }
    return { success: false, error: res?.error || 'Failed to start background sync' };
  }

  public static async getSyncJobStatus(jobId: string): Promise<any | null> {
    const res = await this.fetchSyncJobEndpoint(`/api/providers/sync/status/${encodeURIComponent(jobId)}`);
    return res.kind === 'OK' ? res.job : null;
  }

  public static async getSyncJobStatusDetailed(jobId: string): Promise<{
    job: any | null;
    notFound: boolean;
    transient: boolean;
  }> {
    const res = await this.fetchSyncJobEndpoint(`/api/providers/sync/status/${encodeURIComponent(jobId)}`);
    if (res.kind === 'OK') {
      return { job: res.job, notFound: !res.job, transient: false };
    }
    if (res.kind === 'NOT_FOUND') {
      return { job: null, notFound: true, transient: false };
    }
    return { job: null, notFound: false, transient: true };
  }

  public static async getActiveSyncJob(): Promise<any | null> {
    if (this.isClientLoadDataBlocked()) {
      return null;
    }
    const res = await this.fetchSyncJobEndpoint('/api/providers/sync/active');
    return res.kind === 'OK' ? res.job : null;
  }

  public static async cancelSyncJob(jobId: string): Promise<boolean> {
    this.persistActiveJobId(null);
    const res = await this.safeJsonFetch(`/api/providers/sync/cancel/${encodeURIComponent(jobId)}`, { method: 'POST' });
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

  public static async clearClientStorage(options?: { includeSqliteBackup?: boolean }): Promise<void> {
    this.persistActiveJobId(null);
    await ClientCache.clearDynamicData().catch(() => {});

    if (options?.includeSqliteBackup) {
      await wipeAllBrowserIndexedDbs().catch(() => {});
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

    // 0. Clear stale dynamic client caches while preserving session cookies & fallback DB snapshot
    await ClientCache.clearDynamicData().catch(() => {});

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
      maxDurationMs: 21 * 60 * 1000,
      initialJob: startRes.job,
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
    const existing = this.inFlightMatchDetailPromises.get(fixtureId);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const serverData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}`, {
        cache: 'no-store',
      });
      if (serverData?.sqliteBlocked) {
        return null;
      }
      if (serverData && serverData.success && serverData.fixture) {
        return serverData.fixture;
      }
      return null;
    })().finally(() => {
      if (this.inFlightMatchDetailPromises.get(fixtureId) === promise) {
        this.inFlightMatchDetailPromises.delete(fixtureId);
      }
    });

    this.inFlightMatchDetailPromises.set(fixtureId, promise);
    return promise;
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

    const serverData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}/h2h${query}`, {
      cache: 'no-store',
    });
    if (serverData?.sqliteBlocked) {
      return null;
    }
    const h2h = serverData?.success ? (serverData.h2h as HeadToHeadMeasurement | null) : null;
    const hasPopulatedH2H = Boolean(
      h2h &&
        (h2h.matchesCount > 0 ||
          (h2h.homeRecentMatches?.length ?? 0) > 0 ||
          (h2h.awayRecentMatches?.length ?? 0) > 0 ||
          (h2h.recentH2H?.length ?? 0) > 0)
    );
    if (hasPopulatedH2H) {
      return h2h;
    }

    const detailFixture = await this.getMatchDetail(fixtureId);
    const detailH2H =
      detailFixture?.measurements?.h2h || detailFixture?.prediction?.measurements?.h2h;
    if (detailH2H) {
      return detailH2H;
    }

    return h2h || null;
  }

  public static getCachedLiveFixturesSnapshotSync(params?: {
    league?: string;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
  }): LiveFixturesResponse | null {
    if (this.isClientLoadDataBlocked()) return null;
    const league = params?.league || 'ALL';
    const search = (params?.search || '').trim();
    const sortBy = params?.sortBy || 'DEFAULT';
    const marketFilter = params?.marketFilter || 'MOST_LIKELY';
    const popularMarkets = params?.popularMarkets;
    const popularKey = marketFilter === 'POPULAR' && popularMarkets?.length ? popularMarkets.slice(0, 3).join(',') : '';
    const favKey = league === 'FAVORITES' ? buildFavoriteFilterTokens().join('|') : '';
    const cacheKey = `live_${league}_${favKey}_${search.toLowerCase()}_${sortBy}_${marketFilter}_${popularKey}`;
    return ClientCache.getCachedLiveFixturesSync(cacheKey)?.data || null;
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
    const existingInFlight = this.inFlightLiveFixturesPromises.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const requestPromise = (async (): Promise<LiveFixturesResponse> => {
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
          cache: 'no-cache',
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
    })();

    this.inFlightLiveFixturesPromises.set(cacheKey, requestPromise);
    requestPromise.finally(() => {
      if (this.inFlightLiveFixturesPromises.get(cacheKey) === requestPromise) {
        this.inFlightLiveFixturesPromises.delete(cacheKey);
      }
    });
    return requestPromise;
  }

  public static getCachedLiveScoresSnapshotSync(): LiveScore[] | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedLiveScoresSync()?.data || null;
  }

  public static async getLiveScores(): Promise<LiveScore[]> {
    if (this.isClientLoadDataBlocked()) {
      return [];
    }

    if (this.inFlightLiveScoresPromise) {
      return this.inFlightLiveScoresPromise;
    }

    const requestPromise = (async (): Promise<LiveScore[]> => {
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
          cache: 'no-cache',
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
    })();

    this.inFlightLiveScoresPromise = requestPromise.finally(() => {
      if (this.inFlightLiveScoresPromise === requestPromise) {
        this.inFlightLiveScoresPromise = null;
      }
    });
    return this.inFlightLiveScoresPromise;
  }

  public static getCachedHistoricalEvaluationSnapshotSync(
    league = 'ALL',
    limit = 200,
    options?: {
      search?: string;
      sortBy?: string;
      marketFilter?: string;
      popularMarkets?: string[];
    }
  ): {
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
  } | null {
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
    const cached = ClientCache.getEntrySync<{ matches: Fixture[]; groups: LeagueGroupDTO[]; summary: any }>(cacheKey);
    return cached?.data || null;
  }

  public static async getCachedHistoricalEvaluationSnapshot(
    league = 'ALL',
    limit = 200,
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
  } | null> {
    return this.getCachedHistoricalEvaluationSnapshotSync(league, limit, options);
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
    error?: string;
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
    const inFlightKey = `${cacheKey}:${refresh ? 'refresh' : 'normal'}`;
    const existingInFlight = this.inFlightHistoryPromises.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const requestPromise = (async () => {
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

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 45_000) : null;
      let loadError: string | undefined;

      try {
        const res = await fetch(`/api/fixtures/history?${params.toString()}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders(headers),
          cache: refresh ? 'no-store' : 'no-cache',
          signal: controller?.signal,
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
          loadError = serverData?.error || 'Unexpected response loading historical predictions.';
        } else {
          loadError = `Failed to load historical predictions (HTTP ${res.status}).`;
        }
      } catch (err: any) {
        loadError =
          err?.name === 'AbortError'
            ? 'Historical predictions request timed out. Please retry.'
            : err?.message || 'Network error loading historical predictions.';
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      if (cached?.data) {
        return cached.data;
      }

      return { matches: [], groups: [], summary: null, ...(loadError ? { error: loadError } : {}) };
    })();

    this.inFlightHistoryPromises.set(inFlightKey, requestPromise);
    try {
      return await requestPromise;
    } finally {
      if (this.inFlightHistoryPromises.get(inFlightKey) === requestPromise) {
        this.inFlightHistoryPromises.delete(inFlightKey);
      }
    }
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
    leagueRankings?: PersistedLeaguePerformanceRecord[];
    rankingsUpdated?: boolean;
    error?: string;
  }> {
    const serverData = await this.safeJsonFetch('/api/fixtures/predictions/evaluate-imported', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (serverData && serverData.success) {
      await Promise.all([
        ClientCache.invalidateLeaguesCache().catch(() => {}),
        ClientCache.invalidateFixturesCaches().catch(() => {}),
      ]);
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

  public static getCachedBetsSnapshotSync(): SlipBet[] | null {
    if (this.isClientLoadDataBlocked()) return null;
    if (this.cachedBetsList) return this.cachedBetsList;
    const cached = ClientCache.getCachedBetsSync()?.data || null;
    if (cached) {
      this.cachedBetsList = cached;
    }
    return cached;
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
    const existingCache = this.cachedBetsList || ClientCache.getCachedBetsSync()?.data || null;
    this.inFlightBetsPromise = (async () => {
      try {
        const serverData = await this.safeJsonFetch('/api/bets', { cache: 'no-store' });
        if (serverData && serverData.success && Array.isArray(serverData.bets)) {
          this.cachedBetsList = serverData.bets;
          this.cachedBetsTime = Date.now();
          ClientCache.setCachedBets(serverData.bets);
          return serverData.bets;
        }
        return existingCache || [];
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
    ClientCache.clearCachedBets();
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
    ClientCache.clearCachedBets();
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

  private static teamProfileCache = new Map<string, { ts: number; profile: TeamProfileDTO }>();
  private static readonly MAX_TEAM_PROFILE_CACHE = 6;
  private static readonly TEAM_PROFILE_CACHE_TTL_MS = 90_000;

  public static clearTeamProfileCache(): void {
    this.teamProfileCache.clear();
  }

  public static async getTeamProfile(
    params: {
      name: string;
      leagueCode?: string;
      leagueName?: string;
      fixtureId?: string;
      badge?: string;
      force?: boolean;
    },
    options?: { signal?: AbortSignal }
  ): Promise<TeamProfileResponse> {
    if (this.isClientLoadDataBlocked()) {
      return { success: true, sqliteBlocked: true, profile: null };
    }

    const cleanName = (params.name || '').trim();
    if (!cleanName) {
      return { success: false, profile: null, error: 'Team name is required' };
    }

    const cacheKey = `${cleanName.toLowerCase()}::${(params.leagueCode || params.leagueName || '').toLowerCase()}`;
    if (!params.force) {
      const cached = this.teamProfileCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < this.TEAM_PROFILE_CACHE_TTL_MS) {
        this.teamProfileCache.delete(cacheKey);
        this.teamProfileCache.set(cacheKey, cached);
        return { success: true, profile: cached.profile };
      }
    }

    const qs = new URLSearchParams();
    qs.set('name', cleanName);
    if (params.leagueCode) qs.set('leagueCode', params.leagueCode);
    if (params.leagueName) qs.set('leagueName', params.leagueName);
    if (params.fixtureId) qs.set('fixtureId', params.fixtureId);
    if (params.badge) qs.set('badge', params.badge);

    try {
      const res = await fetch(`/api/fixtures/teams/profile?${qs.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders({ Accept: 'application/json' }),
        signal: options?.signal,
      });

      if (res.ok) {
        const data = (await res.json()) as TeamProfileResponse;
        if (data?.sqliteBlocked) {
          return { success: true, sqliteBlocked: true, profile: null };
        }
        if (data?.success && data.profile) {
          if (this.teamProfileCache.size >= this.MAX_TEAM_PROFILE_CACHE) {
            const oldest = this.teamProfileCache.keys().next().value;
            if (oldest !== undefined) this.teamProfileCache.delete(oldest);
          }
          this.teamProfileCache.set(cacheKey, { ts: Date.now(), profile: data.profile });
        }
        return data;
      }

      return {
        success: false,
        profile: null,
        error: `Request failed (${res.status})`,
      };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { success: false, profile: null };
      }
      return {
        success: false,
        profile: null,
        error: err?.message || 'Failed to load team profile',
      };
    }
  }

  public static getCachedCalibrationStatsSnapshotSync(): any | null {
    if (this.isClientLoadDataBlocked()) return null;
    return this.cachedCalibrationData || ClientCache.getCachedCalibrationStatsSync()?.data || null;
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
          void ClientCache.setCachedCalibrationStats(res);
          return res;
        }
        const idbCached = !this.cachedCalibrationData
          ? await ClientCache.getCachedCalibrationStats()
          : null;
        return (
          this.cachedCalibrationData ||
          idbCached?.data || {
            success: false,
            sqliteBlocked: Boolean(res?.sqliteBlocked),
            calibration: null,
          }
        );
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

  public static getCachedLeaguePerformanceRankingsSnapshotSync(): LeaguePerformanceRankingsResponse | null {
    if (this.isClientLoadDataBlocked()) return null;
    return ClientCache.getCachedLeaguePerformanceRankingsSync()?.data || null;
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

    const cached = await ClientCache.getCachedLeaguePerformanceRankings();
    const url = forceRefresh
      ? '/api/stats/league-rankings?refresh=1'
      : '/api/stats/league-rankings';
    const res = await this.safeJsonFetch(url, {
      cache: forceRefresh ? 'no-store' : 'default',
    });
    if (res && res.success) {
      const rankings: PersistedLeaguePerformanceRecord[] = Array.isArray(res.rankings)
        ? res.rankings
        : Array.isArray(res.leagues)
        ? res.leagues
        : [];
      const mapped: LeaguePerformanceRankingsResponse = {
        success: true,
        sqliteBlocked: Boolean(res.sqliteBlocked),
        totalLeagues: Number(res.totalLeagues ?? res.count ?? rankings.length),
        topWinningCount: Number(res.topWinningCount || 0),
        mostLosingCount: Number(res.mostLosingCount || 0),
        importedLeaguesCount: Number(res.importedLeaguesCount || 0),
        rankings,
      };
      if (!mapped.sqliteBlocked) {
        void ClientCache.setCachedLeaguePerformanceRankings(mapped);
      }
      return mapped;
    }
    if (cached?.data) {
      return cached.data;
    }
    return {
      success: false,
      sqliteBlocked: Boolean(res?.sqliteBlocked),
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
        success: false,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        rankings: [],
      };
    }

    const res = await this.safeJsonFetch('/api/stats/league-rankings/recompute', {
      method: 'POST',
    });
    if (res && res.success) {
      const rankings: PersistedLeaguePerformanceRecord[] = Array.isArray(res.rankings)
        ? res.rankings
        : Array.isArray(res.leagues)
        ? res.leagues
        : [];
      const mapped: LeaguePerformanceRankingsResponse = {
        success: true,
        sqliteBlocked: Boolean(res.sqliteBlocked),
        totalLeagues: Number(res.totalLeagues ?? res.count ?? rankings.length),
        topWinningCount: Number(res.topWinningCount || 0),
        mostLosingCount: Number(res.mostLosingCount || 0),
        importedLeaguesCount: Number(res.importedLeaguesCount || 0),
        rankings,
      };
      if (!mapped.sqliteBlocked) {
        void ClientCache.setCachedLeaguePerformanceRankings(mapped);
      }
      return mapped;
    }
    return {
      success: false,
      sqliteBlocked: Boolean(res?.sqliteBlocked),
      totalLeagues: 0,
      topWinningCount: 0,
      mostLosingCount: 0,
      importedLeaguesCount: 0,
      rankings: [],
    };
  }

  public static async clearImportedLeagueOutcomes(): Promise<LeaguePerformanceRankingsResponse> {
    if (this.isClientLoadDataBlocked()) {
      return {
        success: false,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        rankings: [],
      };
    }

    const res = await this.safeJsonFetch('/api/stats/league-rankings/clear-imported', {
      method: 'POST',
    });
    if (res && res.success) {
      const rankings: PersistedLeaguePerformanceRecord[] = Array.isArray(res.rankings)
        ? res.rankings
        : [];
      const mapped: LeaguePerformanceRankingsResponse = {
        success: true,
        sqliteBlocked: Boolean(res.sqliteBlocked),
        totalLeagues: Number(res.totalLeagues ?? rankings.length),
        topWinningCount: Number(res.topWinningCount || 0),
        mostLosingCount: Number(res.mostLosingCount || 0),
        importedLeaguesCount: Number(res.importedLeaguesCount || 0),
        rankings,
      };
      if (!mapped.sqliteBlocked) {
        void ClientCache.setCachedLeaguePerformanceRankings(mapped);
      }
      return mapped;
    }
    return {
      success: false,
      sqliteBlocked: Boolean(res?.sqliteBlocked),
      totalLeagues: 0,
      topWinningCount: 0,
      mostLosingCount: 0,
      importedLeaguesCount: 0,
      rankings: [],
    };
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
    return res || { success: false, error: 'Failed to request verification code.' };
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
    return res || { success: false, verified: false, error: 'Failed to verify code.' };
  }

  public static async downloadDatabaseFile(): Promise<void> {
    const res = await fetch('/api/settings/browser-db-export?download=1', {
      method: 'GET',
      credentials: 'include',
      headers: buildClientAuthHeaders(),
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Failed to download database (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `football_engine_${new Date().toISOString().slice(0, 10)}.db`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  public static async importDatabaseFile(file: File): Promise<{
    success: boolean;
    message?: string;
    error?: string;
  }> {
    try {
      const buffer = await file.arrayBuffer();
      const res = await fetch('/api/settings/browser-db-restore', {
        method: 'POST',
        credentials: 'include',
        headers: buildClientAuthHeaders({ 'Content-Type': 'application/octet-stream' }),
        body: buffer,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Import failed (HTTP ${res.status})` };
      }
      await ClientCache.invalidateLeaguesCache().catch(() => {});
      await ClientCache.invalidateFixturesCaches().catch(() => {});
      return { success: true, message: json.message || 'SQLite database imported successfully.' };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to import database file.' };
    }
  }

  public static async clearAllVolumeData(): Promise<{ success: boolean; message?: string; error?: string }> {
    const res = await this.safeJsonFetch('/api/settings/clear-all-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res) {
      return { success: false, error: 'Failed to clear Railway volume data' };
    }
    return res;
  }
}
