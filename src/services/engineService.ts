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
  BacktestComparisonReport,
} from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import { loggerService, TerminalLogEntry } from './loggerService.js';
import { ClientCache, getCacheStatus, wipeAllBrowserIndexedDbs } from '../core/clientCache.js';
import { buildFavoriteFilterTokens, getFavoriteLeagues } from '../core/favoriteLeagues.js';
import { buildClientAuthHeaders, clearInMemoryAuthToken } from '../lib/authClient.js';
import {
  buildBlockedFeaturedTipsEvaluation as buildBlockedFeaturedTipsEvalHelper,
  buildBlockedValueEdgeEvaluation as buildBlockedValueEdgeEvalHelper,
  fetchSyncJobEndpoint as fetchSyncJobEndpointHelper,
  getPersistedActiveJobId as getPersistedActiveJobIdHelper,
  persistActiveJobId as persistActiveJobIdHelper,
  pollBackgroundSyncJob,
  SYNC_POLL_DEFAULTS,
} from './engineSyncHelpers.js';
import { generateUuid } from '../core/localDb.js';
import {
  cacheBetsSnapshot,
  cacheEngineSettingsSnapshot,
  flushAndSync,
  getLocalBets,
  getLocalEngineSettings,
  getLocalLeagueStandings,
  getSyncStatusSnapshot,
  pullSync,
  queueMutation,
} from './syncEngine.js';
import {
  applyFixtureDelta,
  FixturesDeltaResponse,
  patchFixtureGroups,
} from '../core/fixtureDelta.js';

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
    return buildBlockedFeaturedTipsEvalHelper();
  }

  private static buildBlockedValueEdgeEvaluation(): ValueEdgeEvaluationResponse {
    return buildBlockedValueEdgeEvalHelper();
  }

  private static inFlightGetRequests = new Map<string, Promise<any>>();
  private static inFlightBetsPromise: Promise<SlipBet[]> | null = null;
  private static cachedBetsList: SlipBet[] | null = null;
  private static cachedBetsTime = 0;
  private static inFlightCalibrationPromise: Promise<any> | null = null;
  private static cachedCalibrationData: any = null;
  private static cachedCalibrationTime = 0;
  private static inFlightLeaguesCatalogPromise: Promise<LeagueOptionDTO[]> | null = null;
  private static inFlightStandingsCatalogPromise: Promise<{ syncedCount: number; leagues: StandingsCatalogItem[] }> | null = null;
  private static inFlightLeagueStandingsPromises = new Map<string, Promise<LeagueStandingTable | null>>();
  private static inFlightFeaturedTipsPromise: Promise<FeaturedTipsResponse> | null = null;
  private static inFlightFeaturedTipsEvalPromise: Promise<FeaturedTipsEvaluationResponse> | null = null;
  private static inFlightValueEdgeEvalPromises = new Map<string, Promise<ValueEdgeEvaluationResponse>>();
  private static inFlightLeagueRankingsPromise: Promise<LeaguePerformanceRankingsResponse> | null = null;
  private static inFlightLiveScoresPromise: Promise<LiveScore[]> | null = null;
  private static inFlightLiveFixturesPromises = new Map<string, Promise<LiveFixturesResponse>>();
  private static inFlightMatchDetailPromises = new Map<string, Promise<Fixture | null>>();
  private static inFlightMatchH2HPromises = new Map<string, Promise<HeadToHeadMeasurement | null>>();
  private static inFlightHistoryPromises = new Map<string, Promise<any>>();

  private static async safeJsonFetch(url: string, options?: RequestInit): Promise<any> {
    if (options?.signal?.aborted) {
      return null;
    }

    const isGet = !options?.method || options.method.toUpperCase() === 'GET';
    const canDeduplicate = isGet && options?.cache !== 'no-store' && !options?.signal;

    if (canDeduplicate && this.inFlightGetRequests.has(url)) {
      return this.inFlightGetRequests.get(url)!;
    }

    const fetchPromise = (async () => {
      const maxRetries = isGet ? 2 : 0;
      let attempt = 0;
      const externalSignal = options?.signal;

      while (attempt <= maxRetries) {
        if (externalSignal?.aborted) {
          return null;
        }
        attempt++;
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        const timeoutMs = isGet ? 25000 : 75000;
        const timeoutId = setTimeout(() => {
          controller.abort();
        }, timeoutMs);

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
          if (isProxyTransient) {
            if (attempt <= maxRetries && isGet && !externalSignal?.aborted) {
              await new Promise((resolve) => setTimeout(resolve, attempt * 600));
              continue;
            }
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

            // Avoid logging errors when polling errors or expected auth/gate blocks
            const isErrorsQuery = url.includes('/api/errors');
            const isGatewayError =
              isProxyTransient ||
              errText.includes('Application failed to respond') ||
              errText.includes('Bad Gateway');

            if (!isExpectedGateBlock && !isExpectedAuthBlock && !isErrorsQuery && !isGatewayError && res.status >= 500) {
              loggerService.addLog({
                level: 'ERROR',
                category: 'DATA_FETCH',
                source: 'EngineService',
                message: `Data fetch HTTP ${res.status} on ${url}`,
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
            if (attempt <= maxRetries && isGet && !externalSignal?.aborted) {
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
          if (externalSignal?.aborted) {
            return null;
          }
          const errObj = err instanceof Error ? err : new Error(String(err));
          const isAbort = errObj.name === 'AbortError' || errObj.message.toLowerCase().includes('abort');

          // Transient network hiccup during server restart: retry
          if (!isAbort && attempt <= maxRetries && isGet) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 600));
            continue;
          }

          return null;
        } finally {
          clearTimeout(timeoutId);
          if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
          }
        }
      }
      return null;
    })();

    if (canDeduplicate) {
      this.inFlightGetRequests.set(url, fetchPromise);
      fetchPromise.finally(() => {
        if (this.inFlightGetRequests.get(url) === fetchPromise) {
          this.inFlightGetRequests.delete(url);
        }
      });
    }

    return fetchPromise;
  }

  /** Phase 1 (§1.1): fresh entry => no request at all. */
  private static isEntryFresh(entry: { timestamp: number; stale?: boolean } | null | undefined, policyKey: string): boolean {
    return getCacheStatus(entry as any, policyKey) === 'fresh';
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
    return [
      'query',
      params?.league || 'ALL',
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

  /** Phase 3: the full cache entry (data + timestamp) for a fixtures query. */
  public static getCachedQueryFixturesEntrySync(params?: {
    league?: string;
    favLeagues?: string[];
    dateFilter?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
  }): { data: FixturesQueryResponse; etag?: string; timestamp: number } | null {
    if (this.isClientLoadDataBlocked()) return null;
    const resolvedFavLeagues =
      params?.league === 'FAVORITES'
        ? (params.favLeagues ?? buildFavoriteFilterTokens())
        : undefined;
    const cacheKey = this.buildQueryFixturesCacheKey({
      ...params,
      favLeagues: resolvedFavLeagues,
    });
    return ClientCache.getCachedQueryResponseSync(cacheKey) || null;
  }

  /** Shared query-string builder for /api/fixtures and /api/fixtures/delta. */
  private static buildFixturesUrlParams(params?: {
    league?: string;
    favLeagues?: string[];
    dateFilter?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
    sortBy?: string;
    marketFilter?: string;
    popularMarkets?: string[];
  }): URLSearchParams {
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
    return urlParams;
  }

  /**
   * Phase 3 (§4.2.3): fetches only fixtures changed since `sinceMs` for
   * the same query. Returns null on any failure (network, non-OK status,
   * bad payload) — the caller falls back to a full fetch.
   */
  public static async getFixturesDelta(
    sinceMs: number,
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
    options?: { signal?: AbortSignal }
  ): Promise<FixturesDeltaResponse | null> {
    if (!Number.isFinite(sinceMs) || sinceMs <= 0) return null;
    try {
      const urlParams = this.buildFixturesUrlParams(params);
      urlParams.set('since', String(Math.floor(sinceMs)));
      const res = await fetch(`/api/fixtures/delta?${urlParams.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers: buildClientAuthHeaders({ Accept: 'application/json' }),
        cache: 'no-cache',
        signal: options?.signal ?? AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as FixturesDeltaResponse & { success?: boolean };
      if (!data || data.success !== true || !Array.isArray(data.changed) || !Array.isArray(data.removedIds)) {
        return null;
      }
      return data;
    } catch {
      return null;
    }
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
    if (!options?.forceRefresh && cached?.data && this.isEntryFresh(cached, 'fixtures')) {
      return cached.data;
    }

    const urlParams = this.buildFixturesUrlParams(params);
    if (options?.forceRefresh) urlParams.set('force', '1');

    const qs = urlParams.toString();
    const url = qs ? `/api/fixtures?${qs}` : '/api/fixtures';

    // Phase 2 (§4.2.1): stale entry + matching server signature => nothing
    // changed, return cached without downloading/parsing the full payload.
    if (!options?.forceRefresh && cached?.data && cached.etag) {
      try {
        const sigParams = new URLSearchParams(urlParams);
        sigParams.set('signature', '1');
        const sigRes = await fetch(`/api/fixtures?${sigParams.toString()}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders({ Accept: 'application/json' }),
          cache: 'no-cache',
          signal: AbortSignal.timeout(5000),
        });
        if (sigRes.ok) {
          const sigData = (await sigRes.json()) as { signature?: string | null };
          if (sigData?.signature && sigData.signature === cached.etag) {
            return cached.data;
          }
        }
      } catch {
        // Signature check is advisory; fall through to the normal fetch.
      }
    }

    // Phase 3 (§4.2.3): the signature says something changed (or is
    // unknown) and we hold a stale cached payload — fetch only the
    // fixtures that changed since the cached entry, and patch them into
    // it in place by fixture id. No full payload, no blanking, no spinner
    // while the cached list is on screen. Any delta failure (or a
    // fullRefreshRecommended answer) falls through to the full fetch below.
    if (!options?.forceRefresh && cached?.data && Array.isArray(cached.data.fixtures)) {
      const delta = await this.getFixturesDelta(cached.timestamp, params, {
        signal: options?.signal,
      });
      if (delta && !delta.fullRefreshRecommended) {
        const patchedFixtures = applyFixtureDelta(
          cached.data.fixtures,
          delta.changed,
          delta.removedIds
        );
        const patched: FixturesQueryResponse = {
          ...cached.data,
          fixtures: patchedFixtures,
          groups: patchFixtureGroups(cached.data.groups || [], patchedFixtures),
          count: patchedFixtures.length,
          totalDatabaseCount: delta.totalCount || cached.data.totalDatabaseCount,
        };
        void ClientCache.setCachedQueryResponse(cacheKey, patched, undefined, delta.serverTimestamp);
        return patched;
      }
    }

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
    const cached = ClientCache.getCachedFeaturedTipsSync()?.data;
    if (!cached || cached.regime !== 'TOTAL_ODDS') return null;
    return cached;
  }

  public static async getFeaturedTips(
    forceRefresh = false
  ): Promise<FeaturedTipsResponse> {
    if (this.isClientLoadDataBlocked()) {
      // Never hand the caller an empty payload for a transient blocked
      // gate — the view would paint it and wipe the loaded accas.
      const cached = ClientCache.getCachedFeaturedTipsSync()?.data;
      if (cached?.regime === 'TOTAL_ODDS') {
        return { ...cached, sqliteBlocked: true };
      }
      return { success: true, count: 0, totalOdds: 1.0, tips: [], accumulators: [], sqliteBlocked: true };
    }

    if (!forceRefresh && this.inFlightFeaturedTipsPromise) {
      return this.inFlightFeaturedTipsPromise;
    }

    const requestPromise = (async () => {
      const rawCached = await ClientCache.getCachedFeaturedTips();
      const cached = rawCached?.data?.regime === 'TOTAL_ODDS' ? rawCached : null;
      if (!forceRefresh && cached && this.isEntryFresh(cached, 'featured')) {
        return cached.data;
      }
      const url = forceRefresh
        ? '/api/fixtures/featured-tips?force=1'
        : '/api/fixtures/featured-tips';
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (!forceRefresh && cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30_000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders(headers),
          cache: forceRefresh ? 'no-store' : 'no-cache',
          signal: controller.signal,
        });
        if (res.status === 304 && cached?.data) {
          return cached.data;
        }
        if (res.ok) {
          const data = (await res.json()) as FeaturedTipsResponse;
          if (data?.sqliteBlocked) {
            // Blocked does not mean the cached data is wrong — keep it for
            // paint-first and revalidate later. Wiping here emptied the UI
            // on every transient blocked response (e.g. gate not yet
            // resolved after a reopen).
            ClientCache.markStale('featured');
            return cached?.data ? { ...cached.data, sqliteBlocked: true } : data;
          }
          if (data && data.success && Array.isArray(data.tips)) {
            const etag = res.headers.get('ETag') || undefined;
            void ClientCache.setCachedFeaturedTips(data, etag);
            return data;
          }
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('[EngineService] Featured tips fetch notice:', err?.message);
        }
      } finally {
        clearTimeout(timeoutId);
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

    if (!forceRefresh && this.inFlightFeaturedTipsEvalPromise) {
      return this.inFlightFeaturedTipsEvalPromise;
    }

    const requestPromise = (async (): Promise<FeaturedTipsEvaluationResponse> => {
      const cached = await ClientCache.getCachedFeaturedTipsEvaluation();
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (!forceRefresh && cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }

      const url = forceRefresh
        ? '/api/fixtures/featured-tips/evaluation?force=1'
        : '/api/fixtures/featured-tips/evaluation';

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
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
            ClientCache.markStale('featured');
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
            ODDS_4_8: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_8_20: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_20_50: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_50_100: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_100_300: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_300_600: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_600_1200: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            ODDS_1200_PLUS: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            SAFE_TREBLE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            FOLD_5: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            FOLD_10: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            FOLD_15: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            FOLD_20: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            SAFE_SINGLE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            SAFE_DOUBLE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            LOW: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            MEDIUM: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            MEGA: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            MEGA_50_200: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            MEGA_200_400: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            MEGA_400_800: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            MEGA_800_2000: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          },
          byRegime: {
            TOTAL_ODDS: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            VALUE_PRECISION: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            PRECISION_90: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
            LEGACY: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
          },
        },
        accumulators: [],
        legs: [],
      };
    })();

    if (!forceRefresh) {
      this.inFlightFeaturedTipsEvalPromise = requestPromise.finally(() => {
        if (this.inFlightFeaturedTipsEvalPromise === requestPromise) {
          this.inFlightFeaturedTipsEvalPromise = null;
        }
      });
      return this.inFlightFeaturedTipsEvalPromise;
    }

    return requestPromise;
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

    if (!forceRefresh && this.inFlightValueEdgeEvalPromises.has(url)) {
      return this.inFlightValueEdgeEvalPromises.get(url)!;
    }

    const requestPromise = (async (): Promise<ValueEdgeEvaluationResponse> => {
      const cached = await ClientCache.getCachedValueEdgeEvaluation();
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (!forceRefresh && cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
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
            ClientCache.markStale('featured');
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
    })();

    if (!forceRefresh) {
      this.inFlightValueEdgeEvalPromises.set(url, requestPromise);
      requestPromise.finally(() => {
        if (this.inFlightValueEdgeEvalPromises.get(url) === requestPromise) {
          this.inFlightValueEdgeEvalPromises.delete(url);
        }
      });
    }

    return requestPromise;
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

  /**
   * Bulk "Reconcile now": reconcile every kicked-off match at once in a
   * background server run. Returns immediately with the run state (or the
   * in-progress run when one is already running). No Load Data gate here:
   * the run reconciles from local tables when scraping is off.
   */
  public static async startBulkReconcile(): Promise<{
    success: boolean;
    run?: any;
    alreadyRunning?: boolean;
    syncJobRunning?: boolean;
    error?: string;
  }> {
    const res = await this.safeJsonFetch('/api/reconcile-now', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res) return { success: false, error: 'Could not reach the server.' };
    return res;
  }

  /** Current (or last finished) bulk reconcile run, or null. */
  public static async getBulkReconcileStatus(): Promise<any | null> {
    const res = await this.safeJsonFetch('/api/reconcile-now/status', { cache: 'no-store' });
    if (!res || !res.success) return null;
    return res.run ?? null;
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
      if (!forceRefresh && cached?.data && this.isEntryFresh(cached, 'leagues')) {
        return cached.data;
      }
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cached?.etag && !forceRefresh) {
        headers['If-None-Match'] = cached.etag;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 20_000);
      try {
        const res = await fetch('/api/fixtures/leagues', {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders(headers),
          cache: forceRefresh ? 'no-store' : 'no-cache',
          signal: controller.signal,
        });
        if (res.status === 304 && cached?.data) {
          return cached.data;
        }
        if (res.ok) {
          const data = await res.json();
          if (data?.sqliteBlocked) {
            ClientCache.markStale('leagues');
            return [];
          }
          if (data && data.success && Array.isArray(data.leagues)) {
            const etag = res.headers.get('ETag') || undefined;
            void ClientCache.setCachedLeagues(data.leagues, etag);
            return data.leagues;
          }
        }
      } catch {} finally {
        clearTimeout(timeoutId);
      }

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
    if (!forceRefresh && this.inFlightStandingsCatalogPromise) {
      return this.inFlightStandingsCatalogPromise;
    }
    const task = (async () => {
      const cached = ClientCache.getCachedStandingsCatalogSync();
      if (!forceRefresh && cached?.data && this.isEntryFresh(cached, 'standings')) {
        return cached.data;
      }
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
    })();

    if (!forceRefresh) {
      this.inFlightStandingsCatalogPromise = task.finally(() => {
        if (this.inFlightStandingsCatalogPromise === task) {
          this.inFlightStandingsCatalogPromise = null;
        }
      });
      return this.inFlightStandingsCatalogPromise;
    }
    return task;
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
      signal?: AbortSignal;
    }
  ): Promise<LeagueStandingTable | null> {
    if (this.isClientLoadDataBlocked() || context?.signal?.aborted) {
      return null;
    }
    const cleanCode = (leagueCode || 'england_premier_league').trim();
    const cacheKey = this.buildLeagueStandingsCacheKey(cleanCode, context);
    if (!context?.forceRefresh && !context?.signal && this.inFlightLeagueStandingsPromises.has(cacheKey)) {
      return this.inFlightLeagueStandingsPromises.get(cacheKey)!;
    }

    const task = (async (): Promise<LeagueStandingTable | null> => {
      const cached = ClientCache.getCachedLeagueStandingsSync(cacheKey);
      if (!context?.forceRefresh && cached?.data && this.isEntryFresh(cached, 'standings')) {
        return cached.data;
      }
      const params = new URLSearchParams();
      if (context?.leagueUrl) params.set('leagueUrl', context.leagueUrl);
      if (context?.leagueName) params.set('leagueName', context.leagueName);
      if (context?.homeTeam) params.set('homeTeam', context.homeTeam);
      if (context?.awayTeam) params.set('awayTeam', context.awayTeam);
      const qs = params.toString();
      const url = `/api/fixtures/standings/${encodeURIComponent(cleanCode)}${qs ? `?${qs}` : ''}`;
      const serverData = await this.safeJsonFetch(
        url,
        context?.forceRefresh || context?.signal
          ? {
              cache: context?.forceRefresh ? 'no-store' : 'default',
              signal: context?.signal,
            }
          : undefined
      );
      if (context?.signal?.aborted) {
        return null;
      }
      if (serverData?.sqliteBlocked) {
        // Keep the cached table for paint-first instead of returning null
        // and letting the caller blank the standings.
        return cached?.data || null;
      }
      if (serverData && serverData.success && serverData.standings) {
        const table = serverData.standings as LeagueStandingTable;
        const hasRows =
          (Array.isArray(table.table) && table.table.length > 0) ||
          (Array.isArray(table.groups) && table.groups.length > 0);
        if (hasRows) {
          ClientCache.setCachedLeagueStandings(cacheKey, table);
        }
        return table;
      }
      const localStanding = await getLocalLeagueStandings(cleanCode);
      if (localStanding) {
        ClientCache.setCachedLeagueStandings(cacheKey, localStanding);
        return localStanding;
      }
      return cached?.data || null;
    })();

    if (!context?.forceRefresh && !context?.signal) {
      this.inFlightLeagueStandingsPromises.set(cacheKey, task);
      task.finally(() => {
        if (this.inFlightLeagueStandingsPromises.get(cacheKey) === task) {
          this.inFlightLeagueStandingsPromises.delete(cacheKey);
        }
      });
    }
    return task;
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
        void cacheEngineSettingsSnapshot(serverData.settings);
      }
      return serverData.settings;
    }

    // Fallback to IndexedDB cached settings when server is unreachable/offline
    const localDbSettings = await getLocalEngineSettings();
    if (localDbSettings) {
      localSettings = localDbSettings;
      void ClientCache.setCachedSettings(localDbSettings);
      return localDbSettings;
    }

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
        // Gate off (e.g. on boot before the user turns Load Data on): keep
        // the cached payloads for paint-first; only the volatile live
        // scores are dropped. Wiping here emptied the UI on every reopen.
        ClientCache.markStale('all');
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
      // Only wipe the browser cache when Load Data is switched OFF (the
      // App's off-path clears it too). Toggling it ON used to wipe the
      // just-restored reopen cache, leaving an empty UI.
      if (!resolvedEnabled) {
        await Promise.all([
          ClientCache.clearDynamicData(),
          ClientCache.setCachedLiveScores([]),
        ]);
      }
      return serverData;
    }
    return {
      success: false,
      error: serverData?.error || `Failed to switch Load Data ${enabled ? 'ON' : 'OFF'}.`,
    };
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

    const optimisticSettings: EngineSettings = { ...localSettings, ...newSettings };
    localSettings = optimisticSettings;
    await Promise.all([
      ClientCache.setCachedSettings(optimisticSettings),
      queueMutation(
        'app_settings',
        'engine_settings',
        'upsert',
        { key: 'engine_settings', value: newSettings },
        Date.now()
      ),
    ]);
    await flushAndSync({ force: true }).catch(() => {});
    return localSettings;
  }

  public static persistActiveJobId(jobId: string | null): void {
    persistActiveJobIdHelper(jobId);
  }

  public static getPersistedActiveJobId(): string | null {
    return getPersistedActiveJobIdHelper();
  }

  private static fetchSyncJobEndpoint(url: string, callerSignal?: AbortSignal) {
    return fetchSyncJobEndpointHelper(url, callerSignal);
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
    return pollBackgroundSyncJob(jobId, (id) => this.cancelSyncJob(id), options);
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

    // Clear stale fixture/history caches before starting prediction calculation.
    // Standings, bets and settings stay cached (Phase 1 §1.3 scoped invalidation).
    await ClientCache.clearScope('fixtures').catch(() => {});
    await ClientCache.clearScope('history').catch(() => {});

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
      // P5 (2027-01-02): was a 16-min literal while the server watchdog
      // allows 90 min — the poller CANCELS the server job on maxDuration,
      // so a healthy long prediction run was killed at 16 min. The 150 s
      // inactivity timeout stays the dead-job detector.
      maxDurationMs: SYNC_POLL_DEFAULTS.PREDICTIONS_MAX_DURATION_MS,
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
      autoCalculatePredictions?: boolean;
      startFromStep?: number;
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
        autoCalculatePredictions: options?.autoCalculatePredictions ?? true,
        startFromStep: options?.startFromStep,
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

    // 0. Clear stale fixture/history caches while preserving session cookies & fallback DB snapshot.
    // Standings, bets and settings stay cached (Phase 1 §1.3 scoped invalidation).
    await ClientCache.clearScope('fixtures').catch(() => {});
    await ClientCache.clearScope('history').catch(() => {});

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
      inactivityTimeoutMs: 160_000,
      maxDurationMs: 24 * 60 * 1000,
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

  public static async getMatchDetail(
    fixtureId: string,
    options?: { signal?: AbortSignal }
  ): Promise<Fixture | null> {
    if (this.isClientLoadDataBlocked() || options?.signal?.aborted) {
      return null;
    }
    const existing = !options?.signal ? this.inFlightMatchDetailPromises.get(fixtureId) : undefined;
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const serverData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}`, {
        cache: 'no-store',
        signal: options?.signal,
      });
      if (serverData?.sqliteBlocked || options?.signal?.aborted) {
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

    if (!options?.signal) {
      this.inFlightMatchDetailPromises.set(fixtureId, promise);
    }
    return promise;
  }

  public static async getMatchHeadToHead(
    fixtureId: string,
    homeTeam?: string,
    awayTeam?: string,
    options?: { signal?: AbortSignal }
  ): Promise<HeadToHeadMeasurement | null> {
    if (this.isClientLoadDataBlocked() || options?.signal?.aborted) {
      return null;
    }
    const params = new URLSearchParams();
    if (homeTeam) params.set('home', homeTeam);
    if (awayTeam) params.set('away', awayTeam);
    const query = params.toString() ? `?${params.toString()}` : '';
    const h2hKey = `${fixtureId}::${query}`;
    const existing = !options?.signal ? this.inFlightMatchH2HPromises.get(h2hKey) : undefined;
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const serverData = await this.safeJsonFetch(`/api/fixtures/${encodeURIComponent(fixtureId)}/h2h${query}`, {
        cache: 'no-store',
        signal: options?.signal,
      });
      if (serverData?.sqliteBlocked || options?.signal?.aborted) {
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

      if (options?.signal?.aborted) return null;
      const detailFixture = await this.getMatchDetail(fixtureId, options);
      const detailH2H =
        detailFixture?.measurements?.h2h || detailFixture?.prediction?.measurements?.h2h;
      if (detailH2H) {
        return detailH2H;
      }

      return h2h || null;
    })().finally(() => {
      if (this.inFlightMatchH2HPromises.get(h2hKey) === promise) {
        this.inFlightMatchH2HPromises.delete(h2hKey);
      }
    });

    if (!options?.signal) {
      this.inFlightMatchH2HPromises.set(h2hKey, promise);
    }
    return promise;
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
      if (cached?.data && this.isEntryFresh(cached, 'live')) {
        return cached.data;
      }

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

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 20_000) : null;
      try {
        const res = await fetch(`/api/fixtures/live?${urlParams.toString()}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders(headers),
          cache: 'no-cache',
          signal: controller?.signal,
        });
        if (res.status === 304 && cached?.data) {
          return cached.data;
        }
        if (res.ok) {
          const data = (await res.json()) as LiveFixturesResponse;
          if (data?.sqliteBlocked) {
            ClientCache.markStale('live');
            return data;
          }
          if (data && data.success && Array.isArray(data.fixtures)) {
            const etag = res.headers.get('ETag') || undefined;
            void ClientCache.setCachedLiveFixtures(cacheKey, data, etag);
            return data;
          }
        }
      } catch {} finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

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

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
      try {
        const res = await fetch('/api/providers/live-scores', {
          method: 'GET',
          credentials: 'include',
          headers: buildClientAuthHeaders(headers),
          cache: 'no-cache',
          signal: controller?.signal,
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
      } catch {} finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      return cached?.data || [];
    })();

    this.inFlightLiveScoresPromise = requestPromise.finally(() => {
      if (this.inFlightLiveScoresPromise === requestPromise) {
        this.inFlightLiveScoresPromise = null;
      }
    });
    return this.inFlightLiveScoresPromise;
  }

  /** Shared cache key for history evaluation (also the useCachedQuery key). */
  public static buildHistoricalEvaluationCacheKey(
    league = 'ALL',
    limit = 200,
    options?: {
      search?: string;
      sortBy?: string;
      marketFilter?: string;
      popularMarkets?: string[];
    }
  ): string {
    const search = (options?.search || '').trim();
    const sortBy = options?.sortBy || 'DEFAULT';
    const marketFilter = options?.marketFilter || 'MOST_LIKELY';
    const popularKey =
      marketFilter === 'POPULAR' && options?.popularMarkets?.length
        ? options.popularMarkets.slice(0, 3).join(',')
        : '';
    const favKey = league === 'FAVORITES' ? buildFavoriteFilterTokens().join('|') : '';
    return `history_v2_${league}_${favKey}_${limit}_${search.toLowerCase()}_${sortBy}_${marketFilter}_${popularKey}`;
  }

  /** Phase 3: the full history cache entry (data + timestamp) for the hook. */
  public static getCachedHistoricalEvaluationEntrySync(
    league = 'ALL',
    limit = 200,
    options?: {
      search?: string;
      sortBy?: string;
      marketFilter?: string;
      popularMarkets?: string[];
    }
  ): { data: { matches: Fixture[]; groups: LeagueGroupDTO[]; summary: any }; timestamp: number } | null {
    if (this.isClientLoadDataBlocked()) return null;
    const cacheKey = this.buildHistoricalEvaluationCacheKey(league, limit, options);
    return (
      ClientCache.getEntrySync<{ matches: Fixture[]; groups: LeagueGroupDTO[]; summary: any }>(cacheKey) ||
      null
    );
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
    const cacheKey = this.buildHistoricalEvaluationCacheKey(league, limit, options);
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
    const cacheKey = this.buildHistoricalEvaluationCacheKey(league, limit, options);
    const inFlightKey = `${cacheKey}:${refresh ? 'refresh' : 'normal'}`;
    const existingInFlight = this.inFlightHistoryPromises.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const requestPromise = (async () => {
      const cached = await ClientCache.getEntry<{ matches: Fixture[]; groups: LeagueGroupDTO[]; summary: any }>(cacheKey);
      if (!refresh && cached?.data && this.isEntryFresh(cached, 'history')) {
        return cached.data;
      }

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
            ClientCache.markStale('history');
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
      if (serverData.rankingsUpdated && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('league-performance-updated'));
      }
      return serverData;
    }
    return {
      success: false,
      error: serverData?.error || 'Failed to evaluate imported predictions',
    };
  }

  public static async runBacktestComparison(params: {
    payload?: any;
    useSavedHistory?: boolean;
    sourceLabel?: string;
    useMelbetOdds?: boolean;
    useCalibration?: boolean;
    maxMatches?: number;
  }): Promise<BacktestComparisonReport> {
    const serverData = await this.safeJsonFetch('/api/fixtures/predictions/backtest-compare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (serverData && serverData.success) {
      return serverData as BacktestComparisonReport;
    }
    return {
      success: false,
      error: serverData?.error || 'Failed to run backtest comparison',
      ranAt: new Date().toISOString(),
      sourceLabel: params.sourceLabel || 'Prediction Export',
      options: {
        useMelbetOdds: params.useMelbetOdds !== false,
        useCalibration: params.useCalibration !== false,
        maxMatches: params.maxMatches ?? 250,
      },
      summary: {
        totalInFile: 0,
        comparedCount: 0,
        truncatedCount: 0,
        settledCount: 0,
        pendingCount: 0,
        voidCount: 0,
        oldWonCount: 0,
        oldLostCount: 0,
        latestWonCount: 0,
        latestLostCount: 0,
        oldAccuracyPct: 0,
        latestAccuracyPct: 0,
        accuracyDeltaPct: 0,
        latestBetterCount: 0,
        oldBetterCount: 0,
        bothWonCount: 0,
        bothLostCount: 0,
        pickChangedCount: 0,
        samePickCount: 0,
        h2hBttsActiveCount: 0,
        overallWinner: 'TIE',
        verdictReason: serverData?.error || 'Failed to run backtest comparison.',
        elapsedMs: 0,
      },
      markets: [],
      comparisons: [],
    };
  }

  public static async getErrorLogs(limit = 50): Promise<TerminalLogEntry[]> {
    const serverData = await this.safeJsonFetch(`/api/errors?limit=${encodeURIComponent(String(limit))}`);
    if (serverData && serverData.success && Array.isArray(serverData.errors)) {
      return serverData.errors;
    }
    return loggerService.getErrors(limit);
  }

  public static async clearErrorLogs(): Promise<boolean> {
    await this.safeJsonFetch('/api/errors/clear', { method: 'POST' });
    loggerService.clearErrors();
    return true;
  }

  public static async recordErrorLog(entry: {
    category: 'DATA_FETCH' | 'PREDICTION' | 'SCRAPER' | 'ENGINE' | 'DATABASE';
    source: string;
    message: string;
    details?: any;
  }): Promise<void> {
    loggerService.addLog({ level: 'ERROR', ...entry });
    await this.safeJsonFetch('/api/errors', {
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

  public static async getBets(force = false, options?: { signal?: AbortSignal }): Promise<SlipBet[]> {
    if (this.isClientLoadDataBlocked() || options?.signal?.aborted) {
      // Never hand the caller an empty list for a transient blocked gate
      // — the view would paint it and wipe the loaded bets.
      return this.cachedBetsList || ClientCache.getCachedBetsSync()?.data || [];
    }
    const now = Date.now();
    if (!force && this.cachedBetsList && (now - this.cachedBetsTime < 2500)) {
      return this.cachedBetsList;
    }
    if (!options?.signal && this.inFlightBetsPromise) {
      return this.inFlightBetsPromise;
    }
    const localSnapshot = await getLocalBets();
    const existingCache =
      (localSnapshot.length > 0 ? localSnapshot : null) ||
      this.cachedBetsList ||
      ClientCache.getCachedBetsSync()?.data ||
      null;
    if (existingCache && !this.cachedBetsList) {
      this.cachedBetsList = existingCache;
    }
    const promise = (async () => {
      try {
        // Phase 3 (§3.4): delta-pull only — Dexie is the source of truth
        // and the list itself never needs a full refetch. Pull only rows
        // changed since the last sync (GET /api/sync?since=, via pullSync),
        // then read the list back from Dexie. Skipped entirely when the
        // last sync was <60 s ago and rows are already held locally.
        if (!force) {
          const lastSyncedAt = getSyncStatusSnapshot().lastSyncedAt ?? 0;
          if (existingCache && existingCache.length > 0 && Date.now() - lastSyncedAt < 60_000) {
            return existingCache;
          }
          await pullSync({ signal: options?.signal });
          if (options?.signal?.aborted) {
            return existingCache || [];
          }
          const freshLocal = await getLocalBets();
          if (freshLocal.length > 0) {
            this.cachedBetsList = freshLocal;
            this.cachedBetsTime = Date.now();
            ClientCache.setCachedBets(freshLocal);
            return freshLocal;
          }
          if (existingCache) return existingCache;
        }
        // Full fetch only as a fallback: nothing local at all (first run
        // before any sync), or an explicit force refresh — which also runs
        // the server-side bet evaluation in the bets router.
        const serverData = await this.safeJsonFetch('/api/bets', {
          cache: 'no-store',
          signal: options?.signal,
        });
        if (options?.signal?.aborted) {
          return existingCache || [];
        }
        if (serverData && serverData.success && Array.isArray(serverData.bets)) {
          this.cachedBetsList = serverData.bets;
          this.cachedBetsTime = Date.now();
          ClientCache.setCachedBets(serverData.bets);
          await cacheBetsSnapshot(serverData.bets);
          return serverData.bets;
        }
        return existingCache || [];
      } finally {
        if (this.inFlightBetsPromise === promise) {
          this.inFlightBetsPromise = null;
        }
      }
    })();

    if (!options?.signal) {
      this.inFlightBetsPromise = promise;
    }
    return promise;
  }

  public static async saveBet(bet: SlipBet): Promise<{ success: boolean; error?: string }> {
    if (this.isClientLoadDataBlocked()) {
      return { success: false, error: 'Load Data is switched OFF. Turn on Load Data first.' };
    }
    const normalizedBet: SlipBet = {
      ...bet,
      id: bet.id && bet.id.trim().length > 0 ? bet.id.trim() : generateUuid(),
      placedAt: bet.placedAt || new Date().toISOString(),
    };
    const nowMs = Date.now();
    // Optimistically update RAM & Dexie immediately and queue outbox mutation
    const prev = this.cachedBetsList || ClientCache.getCachedBetsSync()?.data || [];
    const nextList = [normalizedBet, ...prev.filter((b) => b.id !== normalizedBet.id)];
    this.cachedBetsList = nextList;
    this.cachedBetsTime = nowMs;
    ClientCache.setCachedBets(nextList);

    try {
      await queueMutation('bets', normalizedBet.id, 'create', normalizedBet as any, nowMs);
      void flushAndSync({ force: true });
      return { success: true };
    } catch {
      const serverData = await this.safeJsonFetch('/api/bets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(normalizedBet),
      });
      if (serverData && serverData.success) {
        return { success: true };
      }
      return { success: false, error: serverData?.error || 'Failed to save bet slip' };
    }
  }

  public static async deleteBet(id: string): Promise<boolean> {
    if (this.isClientLoadDataBlocked()) {
      return false;
    }
    const nowMs = Date.now();
    const prev = this.cachedBetsList || ClientCache.getCachedBetsSync()?.data || [];
    const nextList = prev.filter((b) => b.id !== id);
    this.cachedBetsList = nextList;
    this.cachedBetsTime = nowMs;
    ClientCache.setCachedBets(nextList);

    try {
      await queueMutation('bets', id, 'delete', { id }, nowMs);
      void flushAndSync({ force: true });
      return true;
    } catch {
      const res = await this.safeJsonFetch(`/api/bets/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      return Boolean(res && res.success);
    }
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

    if (!forceRefresh && this.inFlightLeagueRankingsPromise) {
      return this.inFlightLeagueRankingsPromise;
    }

    const task = (async (): Promise<LeaguePerformanceRankingsResponse> => {
      const cached = await ClientCache.getCachedLeaguePerformanceRankings();
      if (!forceRefresh && cached?.data && this.isEntryFresh(cached, 'rankings')) {
        return cached.data;
      }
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
          manualOverridesCount: Number(res.manualOverridesCount || 0),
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
    })();

    if (!forceRefresh) {
      this.inFlightLeagueRankingsPromise = task.finally(() => {
        if (this.inFlightLeagueRankingsPromise === task) {
          this.inFlightLeagueRankingsPromise = null;
        }
      });
      return this.inFlightLeagueRankingsPromise;
    }
    return task;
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
        manualOverridesCount: Number(res.manualOverridesCount || 0),
        rankings,
      };
      if (!mapped.sqliteBlocked) {
        await Promise.all([
          ClientCache.invalidateLeaguesCache().catch(() => {}),
          ClientCache.invalidateFixturesCaches().catch(() => {}),
        ]);
        await ClientCache.setCachedLeaguePerformanceRankings(mapped).catch(() => {});
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('league-performance-updated', { detail: mapped }));
        }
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
        manualOverridesCount: Number(res.manualOverridesCount || 0),
        rankings,
      };
      if (!mapped.sqliteBlocked) {
        await Promise.all([
          ClientCache.invalidateLeaguesCache().catch(() => {}),
          ClientCache.invalidateFixturesCaches().catch(() => {}),
        ]);
        await ClientCache.setCachedLeaguePerformanceRankings(mapped).catch(() => {});
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('league-performance-updated', { detail: mapped }));
        }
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
      manualOverridesCount: 0,
      rankings: [],
    };
  }

  public static async setLeagueRankingOverride(input: {
    leagueCode?: string;
    leagueName: string;
    country?: string;
    tier: 'TOP_WINNING' | 'MOST_LOSING' | 'NEUTRAL' | 'AUTO';
  }): Promise<LeaguePerformanceRankingsResponse & { error?: string }> {
    if (this.isClientLoadDataBlocked()) {
      return {
        success: false,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        manualOverridesCount: 0,
        rankings: [],
        error: 'Data loading is currently disabled.',
      };
    }

    const res = await this.safeJsonFetch('/api/stats/league-rankings/override', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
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
        manualOverridesCount: Number(res.manualOverridesCount || 0),
        rankings,
      };
      if (!mapped.sqliteBlocked) {
        await Promise.all([
          ClientCache.invalidateLeaguesCache().catch(() => {}),
          ClientCache.invalidateFixturesCaches().catch(() => {}),
        ]);
        await ClientCache.setCachedLeaguePerformanceRankings(mapped).catch(() => {});
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('league-performance-updated', { detail: mapped }));
        }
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
      manualOverridesCount: 0,
      rankings: [],
      error: res?.error || 'Failed to update league ranking.',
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
    void queueMutation(
      'user_preferences',
      'current_user',
      'upsert',
      prefs as Record<string, any>,
      Date.now()
    );
    const res = await this.safeJsonFetch('/api/account/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
    });
    return Boolean(res?.success) || (typeof navigator !== 'undefined' && !navigator.onLine);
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
