import { cleanFixtureId, Fixture, HistoricalMatch, LeagueCode, HeadToHeadMeasurement, LeagueStandingTable, ProviderStatus } from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import { db } from '../core/db.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { cleanStr, findRegisteredMelbetLeague, isExcludedLeague, isSimulationLeague, mapTournamentToLeagueCode } from '../core/leagueMapper.js';
import { getFixtureSortableDateTime, getLeaguePopularityScore } from '../core/leaguePriority.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import { melbetOddsService } from './melbetOddsService.js';

export function extractShotsFromStatsArray(
  statistics?: Array<{ category?: string; homeValue?: any; awayValue?: any }>
): { hs?: number; asShots?: number; hst?: number; ast?: number } {
  let hs: number | undefined;
  let asShots: number | undefined;
  let hst: number | undefined;
  let ast: number | undefined;
  if (!Array.isArray(statistics) || statistics.length === 0) {
    return {};
  }
  for (const st of statistics) {
    const cat = String(st?.category || '').toLowerCase();
    const hRaw = String(st?.homeValue ?? '').trim();
    const aRaw = String(st?.awayValue ?? '').trim();
    if (!cat) continue;
    if (cat.includes('shots on goal') || cat.includes('shots on target')) {
      const pH = parseInt(hRaw, 10);
      const pA = parseInt(aRaw, 10);
      if (Number.isFinite(pH)) hst = pH;
      if (Number.isFinite(pA)) ast = pA;
    } else if (cat.includes('goal attempts') || cat === 'shots' || cat.includes('total shots')) {
      if (hRaw.includes('-') && aRaw.includes('-')) {
        const [hTot, hOn] = hRaw.split('-').map((x) => parseInt(x, 10));
        const [aTot, aOn] = aRaw.split('-').map((x) => parseInt(x, 10));
        if (Number.isFinite(hTot)) hs = hTot;
        if (Number.isFinite(aTot)) asShots = aTot;
        if (Number.isFinite(hOn) && hst === undefined) hst = hOn;
        if (Number.isFinite(aOn) && ast === undefined) ast = aOn;
      } else {
        const pH = parseInt(hRaw, 10);
        const pA = parseInt(aRaw, 10);
        if (Number.isFinite(pH)) hs = pH;
        if (Number.isFinite(pA)) asShots = pA;
      }
    }
  }
  return { hs, asShots, hst, ast };
}

export function parseMatchStatisticsFeedText(rawText: string): {
  statistics: Array<{ category: string; homeValue: string; awayValue: string }>;
  hs?: number;
  asShots?: number;
  hst?: number;
  ast?: number;
} {
  if (!rawText || typeof rawText !== 'string') {
    return { statistics: [] };
  }
  const sections = rawText.split('~');
  const statistics: Array<{ category: string; homeValue: string; awayValue: string }> = [];
  let currentPeriod: 'MATCH' | 'OTHER' | null = null;

  for (const sec of sections) {
    if (!sec) continue;
    const pairs = sec.split('¬');
    let seVal = '';
    let category = '';
    let homeValue = '';
    let awayValue = '';

    for (const p of pairs) {
      const idx = p.indexOf('÷');
      if (idx <= 0) continue;
      const k = p.slice(0, idx);
      const v = p.slice(idx + 1).trim();
      if (k === 'SE') seVal = v;
      else if (k === 'SG') category = v;
      else if (k === 'SH') homeValue = v;
      else if (k === 'SI') awayValue = v;
    }

    if (seVal) {
      const seLow = seVal.toLowerCase();
      if (seLow === 'match' || seLow === 'full time') {
        currentPeriod = 'MATCH';
      } else {
        currentPeriod = 'OTHER';
      }
    }

    if (currentPeriod === 'OTHER') continue;
    if (category && (homeValue !== '' || awayValue !== '')) {
      if (!statistics.some((s) => s.category.toLowerCase() === category.toLowerCase())) {
        statistics.push({ category, homeValue, awayValue });
      }
    }
  }

  const shots = extractShotsFromStatsArray(statistics);
  return { statistics, ...shots };
}

export function convertHistoricalMatchToFixture(m: HistoricalMatch): Fixture {
  const homeScore = m.fthg ?? 0;
  const awayScore = m.ftag ?? 0;

  const stats: Array<{ category: string; homeValue?: any; awayValue?: any }> = [];
  if (m.hs !== undefined && m.asShots !== undefined) {
    stats.push({ category: 'Goal Attempts', homeValue: m.hs, awayValue: m.asShots });
  }
  if (m.hst !== undefined && m.ast !== undefined) {
    stats.push({ category: 'Shots on Goal', homeValue: m.hst, awayValue: m.ast });
  }
  stats.push({ category: 'Goals', homeValue: homeScore, awayValue: awayScore });

  const info = [
    { category: 'Match Date', value: normalizeDateStr(m.matchDate) },
    { category: 'Competition', value: m.leagueName || m.div || 'League' },
    { category: 'Status', value: 'Full Time' },
    { category: 'Result', value: `${homeScore} - ${awayScore}` },
  ];

  return {
    id: m.id ? (m.id.startsWith('hist_') || m.id.startsWith('fs_hist_') ? m.id : `fs_hist_${m.id}`) : `fs_hist_${Math.random()}`,
    providerId: 'FLASHSCORE',
    league: m.div || 'FLASHSCORE',
    leagueName: m.leagueName || m.div || 'FLASHSCORE',
    matchDate: normalizeDateStr(m.matchDate),
    kickOffTime: 'FT',
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    status: 'FINISHED' as const,
    score: { home: homeScore, away: awayScore },
    statistics: stats,
    information: info,
    prediction: undefined,
  };
}



import { GLOBAL_LEAGUES_DATASET } from '../core/globalLeaguesDataset.js';
import {
  getCurrentSeason,
  getUtcDateStr,
  matchesDateFilter,
  normalizeDateStr,
  normalizeTimeStr,
  getStandardDateStr,
} from '../core/dateUtils.js';
import { loggerService } from './loggerService.js';


const FLASHSCORE_FEED_BASE = 'https://www.flashscore.com/x/feed';
const FLASHSCORE_NINJA_BASE = 'https://2.flashscore.ninja/2/x/feed';
const CYRILLIC_REGEX = /[\u0400-\u04FF]/;

function isPredominantlyCyrillicFeed(text?: string | null): boolean {
  if (!text || !CYRILLIC_REGEX.test(text)) return false;
  const zaMatch = text.match(/ZA÷([^¬]+)/);
  if (zaMatch && CYRILLIC_REGEX.test(zaMatch[1])) return true;
  const zyMatch = text.match(/ZY÷([^¬]+)/);
  if (zyMatch && CYRILLIC_REGEX.test(zyMatch[1])) return true;

  const matches = text.match(/[\u0400-\u04FF]/g);
  return (matches ? matches.length : 0) > 30;
}

const FSIGN_HEADER = 'SW9D1eZo';
const STATIC_IMAGE_BASE = 'https://static.flashscore.com/res/image/data/';

import {
  CompetitionContext,
  parseFeedText,
  parseHeadToHeadFeedText,
  parseFlashscoreStandingsFeed,
  buildFallbackH2HFromHistoricalDb,
  mergeH2HMeasurements,
  isPopulatedH2HMeasurement,
  extractTournamentMetadataFromFeed,
  resolveTeamCohort,
  teamMatchScore,
  H2H_PARSER_VERSION,
  ScrapedRawMatch,
} from '../core/feedParser.js';

export type CircuitState = 'CLOSED' | 'HALF_OPEN' | 'OPEN';

export class ScraperCircuitBreaker {
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;
  private state: CircuitState = 'CLOSED';
  private failureThreshold = 5;
  private resetTimeoutMs = 30000;

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    const now = Date.now();

    if (this.state === 'OPEN') {
      if (now - this.lastFailureTime > this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.successCount = 0;
      } else {
        throw new Error('Circuit Breaker OPEN - backing off upstream scraper feed requests');
      }
    }

    try {
      const res = await fn();
      this.onSuccess();
      return res;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  private onSuccess() {
    this.failureCount = 0;
    if (this.state === 'HALF_OPEN') {
      this.successCount++;
      if (this.successCount >= 2) {
        this.state = 'CLOSED';
      }
    }
  }

  private onFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
    }
  }

  public getStatus(): { state: CircuitState; failureCount: number } {
    return { state: this.state, failureCount: this.failureCount };
  }
}

export const scraperCircuitBreaker = new ScraperCircuitBreaker();

export class FlashscoreScraperService {
  private lastFetchTime = 0;
  private CACHE_TTL_MS = 60000; // 1 minute in-memory cache
  private upcomingMultiDaySyncPromise: Promise<Fixture[]> | null = null;
  private lastMultiDaySyncAt = 0;
  private inFlightH2HRequests = new Map<string, Promise<HeadToHeadMeasurement>>();
  private countryHubLinksCache = new Map<string, { fetchedAt: number; links: Array<{ path: string; slug: string; text: string }> }>();

  /**
   * Fetch raw feed string from Flashscore feed endpoint
   */
  private async fetchFlashscoreFeed(path: string): Promise<string | null> {
    if (!isScrapingEnabled()) {
      return null;
    }
    const urls = [
      `${FLASHSCORE_FEED_BASE}/${path}`,
      `${FLASHSCORE_NINJA_BASE}/${path}`,
      `https://1.flashscore.ninja/2/x/feed/${path}`,
      `https://www.flashscore.co.uk/x/feed/${path}`,
      `https://www.flashscore.in/x/feed/${path}`,
    ];

    let lastError: any = null;

    try {
      return await scraperCircuitBreaker.execute(async () => {
        for (let attempt = 0; attempt < urls.length; attempt++) {
          const url = urls[attempt];
          let timeout: NodeJS.Timeout | null = null;
          try {
            if (attempt > 0) {
              const backoffMs = Math.min(2000, Math.pow(2, attempt - 1) * 300) + Math.random() * 150;
              await new Promise((r) => setTimeout(r, backoffMs));
            }

            const controller = new AbortController();
            timeout = setTimeout(() => controller.abort(), 6000);

            const res = await fetch(url, {
              headers: {
                'x-fsign': FSIGN_HEADER,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Referer': 'https://www.flashscore.com/',
                'Origin': 'https://www.flashscore.com',
                'X-Requested-With': 'XMLHttpRequest',
                'Accept': '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
              },
              signal: controller.signal,
            });

            if (res.ok) {
              const text = await res.text();
              // Flashscore responses can sometimes be very short (e.g., A1÷¬~)
              if (text && text.length > 0) {
                if (isPredominantlyCyrillicFeed(text)) {
                  lastError = new Error(`Non-English (Cyrillic) feed returned by ${url}`);
                  continue;
                }
                return text;
              }
              lastError = new Error(`Flashscore feed response empty on ${url}`);
            } else {
              lastError = new Error(`Flashscore HTTP ${res.status} on ${url}`);
            }
          } catch (err: any) {
            const isAbort = err?.name === 'AbortError' || err?.message?.includes('aborted');
            lastError = isAbort
              ? new Error(`Feed connection timed out (${url})`)
              : (err instanceof Error ? err : new Error(String(err)));
          } finally {
            if (timeout) {
              clearTimeout(timeout);
              timeout = null;
            }
          }
        }
        throw lastError || new Error(`All ${urls.length} Flashscore mirrors failed for path ${path}`);
      });
    } catch (cbErr: any) {
      const localCached = isSqliteEnabled() ? db.getRawFeed(path) : null;
      if (localCached && localCached.rawText && !isPredominantlyCyrillicFeed(localCached.rawText)) {
        return localCached.rawText;
      }

      loggerService.addLog({
        level: 'INFO',
        category: 'SCRAPER',
        source: 'FlashscoreScraperService',
        message: `Flashscore feed fallback for path "${path}": ${cbErr?.message || 'Remote endpoints unavailable'}`,
        details: {
          path,
          error: cbErr?.message,
          timestamp: new Date().toISOString(),
        },
      });

      return null;
    }
  }

  async fetchAndPersistRawFeed(path: string, fixtureId?: string): Promise<string | null> {
    if (!isScrapingEnabled()) return null;
    const rawText = await this.fetchFlashscoreFeed(path);
    if (rawText && isSqliteEnabled()) {
      db.saveRawFeed(fixtureId || path, path, rawText);

      // Automatically parse and persist match records from raw feed text into database tables
      try {
        const rawMatches = parseFeedText(rawText);
        if (rawMatches && rawMatches.length > 0) {
          const upcomingFixturesToSave: Fixture[] = [];
          const scrapedMatchesForDb: any[] = [];
          const historicalMatchesToSave: HistoricalMatch[] = [];
          const statusUpdates: Array<{ id: string; status: string; kickOffTime?: string; score?: { home: number; away: number } }> = [];

          for (const m of rawMatches) {
            const matchDateObj = m.timestamp ? new Date(m.timestamp * 1000) : new Date();
            const year = matchDateObj.getUTCFullYear();
            const month = String(matchDateObj.getUTCMonth() + 1).padStart(2, '0');
            const day = String(matchDateObj.getUTCDate()).padStart(2, '0');
            const dateStr = `${year}-${month}-${day}`;
            const hours = String(matchDateObj.getUTCHours()).padStart(2, '0');
            const minutes = String(matchDateObj.getUTCMinutes()).padStart(2, '0');
            const kickOffTime = `${hours}:${minutes}`;

            const { code, name } = this.mapToLeagueCode(m.tournament, m.country);
            if (isSimulationLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam)) {
              continue;
            }
            const isLive = m.statusCode === '2';
            const isFinished = ['3', '10', '11', '47', '48', '49'].includes(m.statusCode || '');
            const isCancelledOrPostponed = ['4', '5', '6', '36', '37', '38'].includes(m.statusCode || '');
            const mappedStatus = isFinished
              ? 'FINISHED'
              : isLive
              ? 'LIVE'
              : ['5', '36'].includes(m.statusCode || '')
              ? 'CANCELLED'
              : isCancelledOrPostponed
              ? 'POSTPONED'
              : 'SCHEDULED';

            if (isFinished && m.homeScore !== undefined && m.awayScore !== undefined) {
              const ftr = m.homeScore > m.awayScore ? 'H' : m.homeScore < m.awayScore ? 'A' : 'D';
              const shots = extractShotsFromStatsArray(m.statistics);
              historicalMatchesToSave.push({
                id: `fs_hist_${m.matchId}`,
                div: code,
                season: getCurrentSeason(),
                matchDate: dateStr,
                homeTeam: m.homeTeam,
                awayTeam: m.awayTeam,
                fthg: m.homeScore,
                ftag: m.awayScore,
                ftr,
                hthg: m.homeHtScore !== undefined && Number.isFinite(m.homeHtScore) ? m.homeHtScore : undefined,
                htag: m.awayHtScore !== undefined && Number.isFinite(m.awayHtScore) ? m.awayHtScore : undefined,
                ...shots,
              });
              statusUpdates.push({
                id: `fs_${m.matchId}`,
                status: 'FINISHED',
                kickOffTime: 'FT',
                score: { home: m.homeScore, away: m.awayScore },
              });
            } else if (isCancelledOrPostponed) {
              statusUpdates.push({
                id: `fs_${m.matchId}`,
                status: mappedStatus,
                kickOffTime: mappedStatus,
              });
            } else if (
              !isFinished &&
              !isCancelledOrPostponed &&
              !isExcludedLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam) &&
              melbetOddsService.isLeagueOnMelbet(code, name, m.country, m.tournament)
            ) {
              upcomingFixturesToSave.push({
                id: `fs_${m.matchId}`,
                providerId: 'FLASHSCORE',
                league: code,
                leagueName: name,
                leagueUrl: m.leagueUrl,
                matchDate: dateStr,
                kickOffTime,
                timestamp: m.timestamp,
                homeTeam: m.homeTeam,
                awayTeam: m.awayTeam,
                homeBadge: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined,
                awayBadge: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined,
                status: isLive ? 'LIVE' : 'SCHEDULED',
                stage: m.tournament,
                score: (m.homeScore !== undefined && m.awayScore !== undefined) ? { home: m.homeScore, away: m.awayScore } : undefined,
                minute: m.minute,
                information: [
                  { category: 'Source', value: 'Flashscore Scraping Feed Auto-Parser' },
                  { category: 'Country', value: m.country },
                  { category: 'Competition', value: name },
                ],
                statistics: m.statistics || [],
              });
            }

            if (isFinished || isLive || melbetOddsService.isLeagueOnMelbet(code, name, m.country, m.tournament)) {
              scrapedMatchesForDb.push({
                matchId: m.matchId,
                stage: m.tournament,
                status: mappedStatus,
                date: `${dateStr} ${kickOffTime}`,
                country: m.country,
                leagueName: name,
                home: { name: m.homeTeam, image: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined },
                away: { name: m.awayTeam, image: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined },
                result: {
                  home: m.homeScore !== undefined ? String(m.homeScore) : undefined,
                  away: m.awayScore !== undefined ? String(m.awayScore) : undefined,
                },
                information: [
                  { category: 'Source', value: 'Flashscore Scraping Feed Auto-Parser' },
                  { category: 'Country', value: m.country },
                  { category: 'Competition', value: name },
                ],
                statistics: m.statistics || [],
              });
            }
          }

          if (upcomingFixturesToSave.length > 0) {
            await db.saveUpcomingFixtures(upcomingFixturesToSave);
          }
          if (statusUpdates.length > 0) {
            db.updateUpcomingFixtureStatuses(statusUpdates);
          }
          if (historicalMatchesToSave.length > 0) {
            db.insertHistoricalMatches(historicalMatchesToSave);
          }
          if (scrapedMatchesForDb.length > 0) {
            db.saveFlashscoreScrapedMatches(scrapedMatchesForDb);
          }
        }
      } catch (parseErr) {
        console.error('[FlashscoreScraper] Error auto-parsing raw feed:', parseErr);
      }
    }
    return rawText;
  }

  /**
   * Map tournament/country string to application LeagueCode
   */
  public mapToLeagueCode(tournament: string, country: string): { code: LeagueCode; name: string } {
    const mapped = mapTournamentToLeagueCode(tournament, country);
    return { code: mapped.code as LeagueCode, name: mapped.name };
  }


  private hasMultiDayUpcomingCoverage(): boolean {
    if (!isSqliteEnabled()) return false;
    if (db.hasCyrillicUpcomingData()) {
      db.purgeCyrillicFixtures();
      return false;
    }
    const day0 = getUtcDateStr(0);
    const day1 = getUtcDateStr(1);
    const day2 = getUtcDateStr(2);
    const counts = db.getUpcomingDateCounts([day0, day1, day2]);
    return (counts[day1] || 0) > 0 && (counts[day2] || 0) > 0;
  }

  public async ensureUpcomingMultiDayCoverage(): Promise<void> {
    if (!isScrapingEnabled() || !isSqliteEnabled()) {
      return;
    }
    if (this.hasMultiDayUpcomingCoverage()) {
      return;
    }
    if (Date.now() - this.lastMultiDaySyncAt < 5 * 60 * 1000 && !this.upcomingMultiDaySyncPromise) {
      return;
    }
    try {
      await this.getUpcomingFixtures(undefined, true);
    } catch {
      // Non-fatal fallback; DB returns whatever is currently stored
    }
  }

  /**
   * Scrapes upcoming and scheduled fixtures from Flashscore UTC feeds across days 0..7
   */
  async getUpcomingFixtures(dateFilter?: string, forceRefresh = false): Promise<Fixture[]> {
    const filterUpper = (dateFilter || '').trim().toUpperCase();
    const isSingleDayFilter = Boolean(dateFilter) && !['ALL', 'NEXT_3_DAYS', 'THIS_WEEK'].includes(filterUpper);

    if (!isScrapingEnabled()) {
      return isSqliteEnabled() ? db.getUpcomingFixtures(undefined, dateFilter) : [];
    }
    if (!isSqliteEnabled()) {
      return [];
    }

    // 1. Primary lookup: Return cached SQLite fixtures only if multi-day coverage exists (or requested single day is populated)
    if (!forceRefresh) {
      const sqliteUpcoming = db.getUpcomingFixtures(undefined, dateFilter);
      const hasCoverage = isSingleDayFilter
        ? sqliteUpcoming.length > 0
        : sqliteUpcoming.length > 0 && this.hasMultiDayUpcomingCoverage();
      if (hasCoverage) {
        return sqliteUpcoming;
      }
    }

    const runMultiDayScrape = async (): Promise<Fixture[]> => {
      const scrapedFixtures: Fixture[] = [];
      const scrapedMatchesForDb: any[] = [];
      const seenMatchIds = new Set<string>();

      // Scrape Day 0 (today) through Day 7 using canonical UTC feed (t=0)
      const dayOffsets = [0, 1, 2, 3, 4, 5, 6, 7];
      const feedResults: Array<{ feedPath: string; feedText: string | null }> = [];

      const batchSize = 4;
      for (let i = 0; i < dayOffsets.length; i += batchSize) {
        const batch = dayOffsets.slice(i, i + batchSize);
        const batchResults = await Promise.all(
          batch.map(async (offset) => {
            const feedPath = `f_1_${offset}_0_en_1`;
            const feedText = await this.fetchAndPersistRawFeed(feedPath);
            return { feedPath, feedText };
          })
        );
        feedResults.push(...batchResults);
      }

      for (const { feedPath, feedText } of feedResults) {
        if (!feedText) continue;

        const rawMatches = parseFeedText(feedText);

        for (const m of rawMatches) {
          // Skip finished, cancelled, and postponed matches
          if (['3', '4', '5', '6', '10', '11', '36', '37', '38', '47', '48', '49'].includes(m.statusCode || '')) {
            continue;
          }

          // Guarantee unique fixture ID
          if (seenMatchIds.has(m.matchId)) continue;
          seenMatchIds.add(m.matchId);

          const matchDateObj = m.timestamp ? new Date(m.timestamp * 1000) : new Date();
          const year = matchDateObj.getUTCFullYear();
          const month = String(matchDateObj.getUTCMonth() + 1).padStart(2, '0');
          const day = String(matchDateObj.getUTCDate()).padStart(2, '0');
          const dateStr = `${year}-${month}-${day}`;
          const hours = String(matchDateObj.getUTCHours()).padStart(2, '0');
          const minutes = String(matchDateObj.getUTCMinutes()).padStart(2, '0');
          const kickOffTime = `${hours}:${minutes}`;

          const { code, name } = this.mapToLeagueCode(m.tournament, m.country);
          if (
            isExcludedLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam) ||
            !melbetOddsService.isLeagueOnMelbet(code, name, m.country, m.tournament)
          ) {
            continue;
          }

          const isLive = m.statusCode === '2';
          const fixture: Fixture = {
            id: `fs_${m.matchId}`,
            providerId: 'FLASHSCORE',
            league: code,
            leagueName: name,
            leagueUrl: m.leagueUrl,
            matchDate: dateStr,
            kickOffTime,
            timestamp: m.timestamp,
            homeTeam: m.homeTeam,
            awayTeam: m.awayTeam,
            homeParticipantId: m.homeParticipantId,
            awayParticipantId: m.awayParticipantId,
            homeBadge: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined,
            awayBadge: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined,
            status: isLive ? 'LIVE' : 'SCHEDULED',
            stage: m.tournament,
            score: (m.homeScore !== undefined && m.awayScore !== undefined)
              ? { home: m.homeScore, away: m.awayScore }
              : undefined,
            feed_path: feedPath,
            information: [
              { category: 'Source', value: 'Flashscore Scraping Feed' },
              { category: 'Country', value: m.country },
              { category: 'Competition', value: name },
            ],
            statistics: m.statistics || [],
          } as any;

          scrapedFixtures.push(fixture);

          scrapedMatchesForDb.push({
            matchId: m.matchId,
            stage: m.tournament,
            status: isLive ? 'LIVE' : 'SCHEDULED',
            date: `${dateStr} ${kickOffTime}`,
            country: m.country,
            leagueName: name,
            home: {
              name: m.homeTeam,
              image: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined,
            },
            away: {
              name: m.awayTeam,
              image: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined,
            },
            result: {
              home: m.homeScore !== undefined ? String(m.homeScore) : undefined,
              away: m.awayScore !== undefined ? String(m.awayScore) : undefined,
            },
            information: [
              { category: 'Source', value: 'Flashscore Scraping Feed' },
              { category: 'Country', value: m.country },
              { category: 'Competition', value: name },
            ],
            statistics: m.statistics || [],
          });
        }
      }

      if (scrapedFixtures.length > 0) {
        await db.saveUpcomingFixtures(scrapedFixtures);
        db.saveFlashscoreScrapedMatches(scrapedMatchesForDb);

        loggerService.addLog({
          level: 'SUCCESS',
          category: 'DATA_FETCH',
          source: 'FlashscoreScraper',
          message: `Fetched ${scrapedFixtures.length} upcoming fixtures across days 0..7 from Flashscore UTC feed`,
          details: { count: scrapedFixtures.length, dateFilter: dateFilter || 'All' },
        });

        return scrapedFixtures;
      }

      return db.getUpcomingFixtures();
    };

    if (!this.upcomingMultiDaySyncPromise) {
      this.upcomingMultiDaySyncPromise = runMultiDayScrape().finally(() => {
        this.lastMultiDaySyncAt = Date.now();
        this.upcomingMultiDaySyncPromise = null;
      });
    }

    const allFixtures = await this.upcomingMultiDaySyncPromise;
    if (dateFilter && filterUpper !== 'ALL') {
      return allFixtures.filter((f) => matchesDateFilter(f, dateFilter));
    }
    return allFixtures;
  }

  /**
   * Scrapes multi-day upcoming Flashscore fixtures (days 0..7) and saves them into flashscore_scraped_matches
   * so that upcoming Melbet fixtures can always be aligned to Flashscore IDs for H2H and recent form hydration.
   */
  async syncUpcomingFlashscoreMatches(options?: { shouldStop?: () => boolean }): Promise<number> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) return 0;
    await melbetOddsService.getActiveMelbetLeagues().catch(() => []);
    const dayOffsets = [0, 1, 2, 3, 4, 5, 6, 7];
    const scrapedMatchesForDb: any[] = [];
    const registryEntries: Array<{
      leagueKey: string;
      leagueCode: string;
      leagueName: string;
      country?: string;
      flashscoreUrl?: string;
      flashscoreTournamentId?: string;
      flashscoreStageId?: string;
      flashscoreTemplateId?: string;
      source?: string;
    }> = [];
    const seenLeagueKeys = new Set<string>();
    const seenMatchIds = new Set<string>();

    for (const offset of dayOffsets) {
      if (options?.shouldStop?.()) break;
      const feedPath = `f_1_${offset}_0_en_1`;
      try {
        const feedText = await this.fetchAndPersistRawFeed(feedPath);
        if (!feedText) continue;

        const metas = extractTournamentMetadataFromFeed(feedText);
        for (const meta of metas) {
          const mapped = this.mapToLeagueCode(meta.tournament, meta.country);
          if (
            isExcludedLeague(mapped.code, mapped.name, meta.country, meta.leagueUrl, meta.tournament) ||
            !melbetOddsService.isLeagueOnMelbet(mapped.code, mapped.name, meta.country, meta.tournament)
          ) {
            continue;
          }
          const lKey = mapped.code.toLowerCase();
          if (!seenLeagueKeys.has(lKey)) {
            seenLeagueKeys.add(lKey);
            registryEntries.push({
              leagueKey: lKey,
              leagueCode: lKey,
              leagueName: mapped.name,
              country: meta.country,
              flashscoreUrl: this.normalizeLeagueBasePath(meta.leagueUrl),
              flashscoreTournamentId: meta.tournamentId,
              flashscoreStageId: meta.tournamentStageId,
              flashscoreTemplateId: meta.tournamentTemplateId,
              source: 'FLASHSCORE_DAILY_FEED',
            });
          }
        }

        const rawMatches = parseFeedText(feedText);
        for (const m of rawMatches) {
          if (['3', '4', '5', '6', '10', '11', '36', '37', '38', '47', '48', '49'].includes(m.statusCode || '')) {
            continue;
          }
          if (seenMatchIds.has(m.matchId)) continue;
          seenMatchIds.add(m.matchId);

          const { code, name } = this.mapToLeagueCode(m.tournament, m.country);
          if (
            isExcludedLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam) ||
            !melbetOddsService.isLeagueOnMelbet(code, name, m.country, m.tournament)
          ) {
            continue;
          }

          const matchDateObj = m.timestamp ? new Date(m.timestamp * 1000) : new Date();
          const year = matchDateObj.getUTCFullYear();
          const month = String(matchDateObj.getUTCMonth() + 1).padStart(2, '0');
          const day = String(matchDateObj.getUTCDate()).padStart(2, '0');
          const dateStr = `${year}-${month}-${day}`;
          const hours = String(matchDateObj.getUTCHours()).padStart(2, '0');
          const minutes = String(matchDateObj.getUTCMinutes()).padStart(2, '0');
          const kickOffTime = `${hours}:${minutes}`;

          scrapedMatchesForDb.push({
            matchId: m.matchId,
            stage: m.tournament,
            status: m.statusCode === '2' ? 'LIVE' : 'SCHEDULED',
            date: `${dateStr} ${kickOffTime}`,
            country: m.country,
            leagueName: name,
            home: {
              name: m.homeTeam,
              image: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined,
            },
            away: {
              name: m.awayTeam,
              image: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined,
            },
            result: {
              home: m.homeScore !== undefined ? String(m.homeScore) : undefined,
              away: m.awayScore !== undefined ? String(m.awayScore) : undefined,
            },
            information: [
              { category: 'Source', value: 'Flashscore Scraping Feed' },
              { category: 'Country', value: m.country },
              { category: 'Competition', value: name },
            ],
            statistics: m.statistics || [],
          });
        }
      } catch {}
    }

    if (registryEntries.length > 0) {
      db.upsertLeagueRegistryBatch(registryEntries);
    }

    if (scrapedMatchesForDb.length > 0) {
      db.saveFlashscoreScrapedMatches(scrapedMatchesForDb);
      loggerService.addLog({
        level: 'SUCCESS',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Synchronized ${scrapedMatchesForDb.length} upcoming Flashscore matches across days 0..7 into match index`,
      });
    }
    return scrapedMatchesForDb.length;
  }

  /**
   * Scrapes live in-play scores from Flashscore
   */
  async getLiveScores(): Promise<LiveScore[]> {
    if (!isScrapingEnabled()) {
      return [];
    }
    const feedPath = 'f_1_0_0_en_1';
    const feedText = await this.fetchAndPersistRawFeed(feedPath);
    if (!feedText) {
      // Fallback
      return [];
    }

    const rawMatches = parseFeedText(feedText);
    const seenLiveIds = new Set<string>();
    const liveMatches = rawMatches.filter((m) => {
      if (m.statusCode !== '2') return false;
      if (seenLiveIds.has(m.matchId)) return false;
      seenLiveIds.add(m.matchId);
      return true;
    });

    const liveScores: LiveScore[] = [];
    for (const m of liveMatches) {
      const { code, name } = this.mapToLeagueCode(m.tournament || '', m.country || '');
      if (isSimulationLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam)) {
        continue;
      }

      let computedMinute = 45;
      let status: LiveScore['status'] = 'FIRST_HALF';

      const nowSec = Math.floor(Date.now() / 1000);
      const startSec = m.timestamp || 0;

      if (m.periodCode === '12') {
        status = 'FIRST_HALF';
        if (startSec > 0) {
          const elapsed = Math.floor((nowSec - startSec) / 60);
          computedMinute = Math.max(1, Math.min(45, elapsed));
        } else {
          computedMinute = 25;
        }
      } else if (m.periodCode === '10' || m.periodCode === '19') {
        computedMinute = 45;
        status = 'HALF_TIME';
      } else if (m.periodCode === '13') {
        status = 'SECOND_HALF';
        if (startSec > 0) {
          const elapsed2 = 45 + Math.floor((nowSec - (startSec + 3600)) / 60);
          computedMinute = Math.max(46, Math.min(90, elapsed2));
        } else {
          computedMinute = 70;
        }
      } else if (m.periodCode === '14') {
        status = 'EXTRA_TIME';
        if (startSec > 0) {
          const elapsedET = 90 + Math.floor((nowSec - (startSec + 6300)) / 60);
          computedMinute = Math.max(91, Math.min(120, elapsedET));
        } else {
          computedMinute = 105;
        }
      } else if (startSec > 0) {
        const elapsed = Math.floor((nowSec - startSec) / 60);
        computedMinute = Math.max(1, Math.min(90, elapsed));
      }

      const finalMinute = (m.minute && m.minute > 0) ? m.minute : computedMinute;

      liveScores.push({
        fixtureId: `fs_${m.matchId}`,
        league: code,
        leagueName: name,
        homeTeam: m.homeTeam,
        awayTeam: m.awayTeam,
        homeScore: m.homeScore ?? 0,
        awayScore: m.awayScore ?? 0,
        minute: finalMinute,
        status,
        events: [],
      });
    }

    return liveScores;
  }


  /**
   * Refreshes and persists daily UTC Flashscore feed (t=0) for a given day offset (-7..1)
   */
  public async syncDailyFeedForOffset(offsetDays: number): Promise<boolean> {
    if (!isScrapingEnabled()) {
      return false;
    }
    const clampedOffset = Math.max(-7, Math.min(1, Math.trunc(offsetDays)));
    const feedPath = `f_1_${clampedOffset}_0_en_1`;
    const rawText = await this.fetchAndPersistRawFeed(feedPath);
    return Boolean(rawText && rawText.length > 0);
  }

  /**
   * Queries Flashscore lightweight match header feed (dc_1_<id>) for authoritative status and score.
   * Uses a short timeout and bypasses the global scraperCircuitBreaker so individual lookup misses never block bulk feeds.
   */
  public async fetchMatchStatusAndScore(matchId: string): Promise<{
    statusCode: string;
    status: 'FINISHED' | 'LIVE' | 'SCHEDULED' | 'POSTPONED' | 'CANCELLED';
    homeScore?: number;
    awayScore?: number;
    minute?: number;
  } | null> {
    if (!isScrapingEnabled()) {
      return null;
    }
    const cleanId = String(matchId || '')
      .replace(/^fs_hist_/, '')
      .replace(/^fs_/, '')
      .replace(/^hist_/, '')
      .replace(/^scraped_/, '')
      .trim();

    if (!cleanId) return null;

    const urls = [
      `${FLASHSCORE_FEED_BASE}/dc_1_${cleanId}`,
      `${FLASHSCORE_NINJA_BASE}/dc_1_${cleanId}`,
    ];

    for (const url of urls) {
      let timeout: NodeJS.Timeout | null = null;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(url, {
          headers: {
            'x-fsign': FSIGN_HEADER,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Referer': 'https://www.flashscore.com/',
            'Origin': 'https://www.flashscore.com',
            'X-Requested-With': 'XMLHttpRequest',
            'Accept': '*/*',
          },
          signal: controller.signal,
        });

        if (!res.ok) continue;
        const text = await res.text();
        if (!text || (!text.includes('DB÷') && !text.includes('DA÷') && !text.includes('DE÷'))) {
          continue;
        }

        const kv: Record<string, string> = {};
        for (const section of text.split('~')) {
          for (const part of section.split('¬')) {
            const sepIdx = part.indexOf('÷');
            if (sepIdx > 0) {
              kv[part.slice(0, sepIdx)] = part.slice(sepIdx + 1);
            }
          }
        }

        const statusCode = kv['DB'] || kv['DA'] || kv['DZ'] || '';
        const parsedHome = kv['DE'] !== undefined && kv['DE'] !== '' ? parseInt(kv['DE'], 10) : NaN;
        const parsedAway = kv['DF'] !== undefined && kv['DF'] !== '' ? parseInt(kv['DF'], 10) : NaN;
        const homeScore = Number.isFinite(parsedHome) ? parsedHome : undefined;
        const awayScore = Number.isFinite(parsedAway) ? parsedAway : undefined;

        let status: 'FINISHED' | 'LIVE' | 'SCHEDULED' | 'POSTPONED' | 'CANCELLED' = 'SCHEDULED';
        if (['3', '10', '11', '47', '48', '49'].includes(statusCode)) {
          status = 'FINISHED';
        } else if (statusCode === '2') {
          status = 'LIVE';
        } else if (['5', '36'].includes(statusCode)) {
          status = 'CANCELLED';
        } else if (['4', '6', '37', '38'].includes(statusCode)) {
          status = 'POSTPONED';
        }

        let minute: number | undefined;
        if (status === 'LIVE') {
          const rawMin = parseInt(kv['DD'] || kv['DM'] || '', 10);
          if (Number.isFinite(rawMin) && rawMin > 0) {
            minute = rawMin;
          } else {
            const period = kv['DC'] || '';
            const nowSec = Math.floor(Date.now() / 1000);
            const periodStart = parseInt(kv['DK'] || kv['AD'] || '', 10);
            if (period === '10' || period === '19') {
              minute = 45;
            } else if (Number.isFinite(periodStart) && periodStart > 0) {
              const elapsed = Math.floor((nowSec - periodStart) / 60);
              if (period === '13') minute = Math.max(46, Math.min(90, 45 + elapsed));
              else if (period === '14') minute = Math.max(91, Math.min(120, 90 + elapsed));
              else minute = Math.max(1, Math.min(45, elapsed));
            }
          }
        }

        return { statusCode, status, homeScore, awayScore, minute };
      } catch {
        // Try next mirror
      } finally {
        if (timeout) {
          clearTimeout(timeout);
          timeout = null;
        }
      }
    }

    return null;
  }

  /**
   * Clears in-memory caches for fresh scraping
   */
  public clearCaches(): void {
    this.lastFetchTime = 0;
    this.lastMultiDaySyncAt = 0;
    this.countryHubLinksCache.clear();
  }

  /**
   * Playwright headless browser fallback when direct HTTP feed requests fail or hit Cloudflare/403/429
   */
  private async runPlaywrightScraperFallback(seasonUrl: string): Promise<HistoricalMatch[]> {
    if (!isScrapingEnabled()) {
      return [];
    }
    loggerService.addLog({
      level: 'INFO',
      category: 'SCRAPER',
      source: 'FlashscoreScraperService',
      message: `Executing Playwright headless browser fallback for URL: ${seasonUrl}`,
    });

    const matches: HistoricalMatch[] = [];
    try {
      // Dynamic import of playwright via indirect evaluation so Vite dev server AST scanner does not try to bundle browser/Node playwright dependencies
      // @ts-ignore
      const pwImport = new Function('m', 'return import(m)');
      const { chromium } = await pwImport('playwright');
      if (!chromium) return matches;
      
      const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] }).catch(() => null);
      if (!browser) return matches;

      const context = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      }).catch(() => null);
      if (!context) {
        await browser.close().catch(() => {});
        return matches;
      }

      const page = await context.newPage().catch(() => null);
      if (!page) {
        await browser.close().catch(() => {});
        return matches;
      }

      await page.goto(seasonUrl, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});

      // Click "Show more matches" if available
      const loadMoreSelector = '[data-testid="wcl-buttonLink"]';
      for (let i = 0; i < 3; i++) {
        try {
          const btn = await page.$(loadMoreSelector);
          if (!btn) break;
          await btn.click();
          await page.waitForTimeout(400);
        } catch {
          break;
        }
      }

      // Extract match elements from DOM including .event__time for chronological accuracy
      const rawDOMMatches = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('.event__match.event__match--static.event__match--twoLine'));
        return els.map((el) => {
          const id = el.id ? el.id.replace('g_1_', '') : '';
          const home = el.querySelector('.event__participant--home')?.textContent?.trim() || '';
          const away = el.querySelector('.event__participant--away')?.textContent?.trim() || '';
          const scoreHome = el.querySelector('.event__score--home')?.textContent?.trim() || '';
          const scoreAway = el.querySelector('.event__score--away')?.textContent?.trim() || '';
          const timeText = el.querySelector('.event__time')?.textContent?.trim() || '';
          return { id, home, away, scoreHome, scoreAway, timeText };
        });
      }).catch(() => []);

      await browser.close().catch(() => {});

      const seasonUrlMatch = seasonUrl.match(/-(\d{4})-(\d{4})\//);
      const resolvedSeason = seasonUrlMatch
        ? `${seasonUrlMatch[1]}/${seasonUrlMatch[2]}`
        : getCurrentSeason();
      const [seasonStartYearStr, seasonEndYearStr] = resolvedSeason.split('/');
      const seasonStartYear = parseInt(seasonStartYearStr, 10) || new Date().getUTCFullYear();
      const seasonEndYear = parseInt(seasonEndYearStr, 10) || seasonStartYear;

      for (const m of rawDOMMatches) {
        if (!m.id || !m.home || !m.away) continue;
        const hScore = parseInt(m.scoreHome, 10);
        const aScore = parseInt(m.scoreAway, 10);
        if (isNaN(hScore) || isNaN(aScore)) continue;

        let parsedMatchDate: string | null = null;
        const fullDateMatch = m.timeText.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
        if (fullDateMatch) {
          parsedMatchDate = `${fullDateMatch[3]}-${fullDateMatch[2].padStart(2, '0')}-${fullDateMatch[1].padStart(2, '0')}`;
        } else {
          const shortDateMatch = m.timeText.match(/(\d{1,2})\.(\d{1,2})\./);
          if (shortDateMatch) {
            const monthNum = parseInt(shortDateMatch[2], 10);
            const inferredYear = monthNum >= 7 ? seasonStartYear : seasonEndYear;
            parsedMatchDate = `${inferredYear}-${shortDateMatch[2].padStart(2, '0')}-${shortDateMatch[1].padStart(2, '0')}`;
          }
        }
        if (!parsedMatchDate) continue;

        const ftr = hScore > aScore ? 'H' : hScore < aScore ? 'A' : 'D';
        matches.push({
          id: `fs_hist_${m.id}`,
          div: 'FLASHSCORE',
          season: resolvedSeason,
          matchDate: normalizeDateStr(parsedMatchDate),
          homeTeam: m.home,
          awayTeam: m.away,
          fthg: hScore,
          ftag: aScore,
          ftr,
        });
      }

      if (matches.length > 0) {
        loggerService.addLog({
          level: 'SUCCESS',
          category: 'SCRAPER',
          source: 'FlashscoreScraperService',
          message: `Playwright headless fallback successfully retrieved ${matches.length} matches from ${seasonUrl}`,
        });
      }
    } catch (err: any) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'FlashscoreScraperService',
        message: `Playwright headless fallback skipped for ${seasonUrl}: ${err?.message || err}`,
      });
    }

    return matches;
  }

  /**
   * Discovers and scrapes full multi-year season archive results for a given tournament path
   */
  async scrapeLeagueArchive(
    baseLeaguePath: string,
    leagueCode: string,
    maxSeasons = 2,
    allowPlaywrightFallback = false
  ): Promise<HistoricalMatch[]> {
    if (!isScrapingEnabled() || isSimulationLeague(leagueCode, undefined, undefined, baseLeaguePath)) {
      return [];
    }
    const historicalMatches: HistoricalMatch[] = [];
    const seenMatchIds = new Set<string>();

    try {
      // 1. Fetch the /archive/ page to discover past season URLs
      const archiveUrl = `https://www.flashscore.com${baseLeaguePath.replace(/\/results\/?$/, '')}/archive/`;
      let seasonUrls: string[] = [`https://www.flashscore.com${baseLeaguePath}`];

      let archiveTimeout: ReturnType<typeof setTimeout> | null = null;
      try {
        const controller = new AbortController();
        archiveTimeout = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(archiveUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          },
          signal: controller.signal,
        });

        if (res.ok) {
          const html = await res.text();
          const seasonMatches = Array.from(html.matchAll(/href=["'](\/football\/[a-z0-9-]+\/[a-z0-9-]+-[0-9]{4}-[0-9]{4}\/results\/)["']/g));
          const extractedUrls = Array.from(new Set(seasonMatches.map((m) => `https://www.flashscore.com${m[1]}`)));
          if (extractedUrls.length > 0) {
            seasonUrls = [...seasonUrls, ...extractedUrls].slice(0, maxSeasons);
          }
        }
      } catch (err) {
        loggerService.addLog({
          level: 'INFO',
          category: 'SCRAPER',
          source: 'FlashscoreScraperService',
          message: `Archive listing fetch note for ${leagueCode}: ${err}`,
        });
      } finally {
        if (archiveTimeout) clearTimeout(archiveTimeout);
      }

      // 2. Scrape results for each discovered season
      for (const seasonUrl of seasonUrls) {
        if (!isScrapingEnabled()) break;
        let seasonMatchesExtracted = 0;
        let seasonTimeout: ReturnType<typeof setTimeout> | null = null;
        try {
          const controller = new AbortController();
          seasonTimeout = setTimeout(() => controller.abort(), 4000);
          const res = await fetch(seasonUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            },
            signal: controller.signal,
          });

          if (res.ok) {
            const html = await res.text();
            const resultsMatch = html.match(/cjs\.initialFeeds\[['"](?:summary-)?results['"]\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);

            if (resultsMatch && resultsMatch[1]) {
              const sections = resultsMatch[1].split('~');
              const seasonSlugMatch = seasonUrl.match(/-(\d{4})-(\d{4})\//);
              const urlSeason = seasonSlugMatch
                ? `${seasonSlugMatch[1]}/${seasonSlugMatch[2]}`
                : null;
              for (const s of sections) {
                if (!s.startsWith('AA÷')) continue;
                const parts = s.split('¬');
                const data: Record<string, string> = {};
                for (const p of parts) {
                  const sepIdx = p.indexOf('÷');
                  if (sepIdx > 0) data[p.slice(0, sepIdx)] = p.slice(sepIdx + 1);
                }
                const matchId = data['AA'];
                if (!matchId || seenMatchIds.has(matchId)) continue;
                const finishedCodes = ['3', '10', '11', '47', '48', '49'];
                if (!finishedCodes.includes(data['AB'] || '') || data['AG'] === undefined || data['AH'] === undefined) continue;

                const homeTeam = (data['AE'] || '').trim();
                const awayTeam = (data['AF'] || '').trim();
                const homeScore = parseInt(data['AG'], 10);
                const awayScore = parseInt(data['AH'], 10);
                if (!homeTeam || !awayTeam || isNaN(homeScore) || isNaN(awayScore)) continue;

                const ts = parseInt(data['AD'] || '0', 10);
                if (!Number.isFinite(ts) || ts <= 0) continue;

                seenMatchIds.add(matchId);
                const matchDateObj = new Date(ts * 1000);
                const matchDate = normalizeDateStr(getStandardDateStr(matchDateObj));
                const inferSeasonFromDate = () => {
                  const y = matchDateObj.getUTCFullYear();
                  const m = matchDateObj.getUTCMonth();
                  return m >= 6 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
                };
                const ftr = homeScore > awayScore ? 'H' : homeScore < awayScore ? 'A' : 'D';
                const htHomeRaw = data['BC'] !== undefined && data['BC'] !== '' ? parseInt(data['BC'], 10) : NaN;
                const htAwayRaw = data['BD'] !== undefined && data['BD'] !== '' ? parseInt(data['BD'], 10) : NaN;

                historicalMatches.push({
                  id: `fs_hist_${matchId}`,
                  div: leagueCode,
                  season: urlSeason || inferSeasonFromDate(),
                  matchDate,
                  homeTeam,
                  awayTeam,
                  fthg: homeScore,
                  ftag: awayScore,
                  ftr,
                  hthg: Number.isFinite(htHomeRaw) ? htHomeRaw : undefined,
                  htag: Number.isFinite(htAwayRaw) ? htAwayRaw : undefined,
                });
                seasonMatchesExtracted++;
              }
            }
          }
        } catch (err) {
          if (allowPlaywrightFallback) {
            const fallbackResults = await this.runPlaywrightScraperFallback(seasonUrl);
            for (const fm of fallbackResults) {
              if (!seenMatchIds.has(fm.id)) {
                seenMatchIds.add(fm.id);
                historicalMatches.push({ ...fm, div: leagueCode });
              }
            }
          }
        } finally {
          if (seasonTimeout) clearTimeout(seasonTimeout);
        }

        if (allowPlaywrightFallback && seasonMatchesExtracted === 0) {
          const fallbackResults = await this.runPlaywrightScraperFallback(seasonUrl);
          for (const fm of fallbackResults) {
            if (!seenMatchIds.has(fm.id)) {
              seenMatchIds.add(fm.id);
              historicalMatches.push({ ...fm, div: leagueCode });
            }
          }
        }
      }
    } catch (err: any) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'FlashscoreScraperService',
        message: `Skipped archive scrape for ${leagueCode}: ${err?.message || err}`,
      });
    }

    return historicalMatches;
  }

  private getMarqueeLeagues(): Array<{ code: string; name: string; country: string; url: string }> {
    const all: Array<{ code: string; name: string; country: string; url: string }> = [
      { code: 'england_premier_league', name: 'Premier League', country: 'England', url: '/football/england/premier-league/' },
      { code: 'spain_la_liga', name: 'La Liga', country: 'Spain', url: '/football/spain/laliga/' },
      { code: 'germany_bundesliga', name: 'Bundesliga', country: 'Germany', url: '/football/germany/bundesliga/' },
      { code: 'italy_serie_a', name: 'Serie A', country: 'Italy', url: '/football/italy/serie-a/' },
      { code: 'france_ligue_1', name: 'Ligue 1', country: 'France', url: '/football/france/ligue-1/' },
      { code: 'europe_champions_league_league_phase', name: 'UEFA Champions League', country: 'Europe', url: '/football/europe/champions-league/' },
      { code: 'europe_europa_league_league_phase', name: 'UEFA Europa League', country: 'Europe', url: '/football/europe/europa-league/' },
      { code: 'europe_uefa_conference_league', name: 'UEFA Conference League', country: 'Europe', url: '/football/europe/conference-league/' },
      { code: 'england_championship', name: 'EFL Championship', country: 'England', url: '/football/england/championship/' },
      { code: 'netherlands_eredivisie', name: 'Eredivisie', country: 'Netherlands', url: '/football/netherlands/eredivisie/' },
      { code: 'portugal_primeira_liga', name: 'Liga Portugal', country: 'Portugal', url: '/football/portugal/liga-portugal/' },
      { code: 'germany_2_bundesliga', name: '2. Bundesliga', country: 'Germany', url: '/football/germany/2-bundesliga/' },
      { code: 'france_ligue_2', name: 'Ligue 2', country: 'France', url: '/football/france/ligue-2/' },
      { code: 'italy_serie_b', name: 'Serie B', country: 'Italy', url: '/football/italy/serie-b/' },
      { code: 'spain_la_liga_2', name: 'LaLiga2', country: 'Spain', url: '/football/spain/laliga2/' },
      { code: 'turkey_super_lig', name: 'Süper Lig', country: 'Turkey', url: '/football/turkey/super-lig/' },
      { code: 'belgium_jupiler_pro_league', name: 'Jupiler Pro League', country: 'Belgium', url: '/football/belgium/jupiler-pro-league/' },
      { code: 'scotland_premiership', name: 'Premiership', country: 'Scotland', url: '/football/scotland/premiership/' },
      { code: 'austria_bundesliga', name: 'Bundesliga', country: 'Austria', url: '/football/austria/bundesliga/' },
      { code: 'switzerland_super_league', name: 'Super League', country: 'Switzerland', url: '/football/switzerland/super-league/' },
      { code: 'denmark_superliga', name: 'Superliga', country: 'Denmark', url: '/football/denmark/superliga/' },
      { code: 'norway_eliteserien', name: 'Eliteserien', country: 'Norway', url: '/football/norway/eliteserien/' },
      { code: 'sweden_allsvenskan', name: 'Allsvenskan', country: 'Sweden', url: '/football/sweden/allsvenskan/' },
      { code: 'greece_super_league', name: 'Super League', country: 'Greece', url: '/football/greece/super-league/' },
      { code: 'poland_ekstraklasa', name: 'Ekstraklasa', country: 'Poland', url: '/football/poland/ekstraklasa/' },
      { code: 'mexico_liga_mx', name: 'Liga MX', country: 'Mexico', url: '/football/mexico/liga-mx/' },
      { code: 'argentina_liga_profesional', name: 'Torneo Betano', country: 'Argentina', url: '/football/argentina/torneo-betano/' },
      { code: 'japan_j1_league', name: 'J1 League', country: 'Japan', url: '/football/japan/j1-league/' },
      { code: 'south_korea_k_league_1', name: 'K League 1', country: 'South Korea', url: '/football/south-korea/k-league-1/' },
    ];
    if (!melbetOddsService.hasActiveMelbetLeaguesLoaded()) {
      return all;
    }
    return all.filter((m) => melbetOddsService.isLeagueOnMelbet(m.code, m.name, m.country));
  }

  private slugifySegment(raw?: string): string {
    return String(raw || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  private parseCountryAndTournament(leagueName?: string, country?: string): { country: string; tournament: string } {
    const rawName = String(leagueName || '').trim();
    const rawCountry = String(country || '').trim();
    if (rawName.includes(':')) {
      const idx = rawName.indexOf(':');
      const prefix = rawName.slice(0, idx).trim();
      const suffix = rawName.slice(idx + 1).trim();
      return {
        country: rawCountry || prefix || 'International',
        tournament: suffix || rawName,
      };
    }
    return {
      country: rawCountry || 'International',
      tournament: rawName,
    };
  }

  /**
   * Seeds and synchronizes `league_registry` from marquee leagues, global dataset,
   * discovered Flashscore feeds, upcoming fixtures, and historical match counts.
   */
  public seedAndSyncLeagueRegistry(extraUpcoming?: Fixture[]): void {
    if (!isSqliteEnabled()) return;
    try {
      const matchCountMap = db.getLeagueRegistryMatchCountMap();
      const urlMap = this.getKnownStandingsUrlMap();
      const merged = new Map<string, {
        leagueKey: string;
        leagueCode: string;
        leagueName: string;
        country?: string;
        flashscoreUrl?: string;
        flashscoreTournamentId?: string;
        flashscoreStageId?: string;
        flashscoreTemplateId?: string;
        source?: string;
        archiveMatchesCount?: number;
      }>();

      const melbetLoaded = melbetOddsService.hasActiveMelbetLeaguesLoaded();

      const mergeEntry = (entry: {
        leagueCode: string;
        leagueName: string;
        country?: string;
        flashscoreUrl?: string;
        flashscoreTournamentId?: string;
        flashscoreStageId?: string;
        flashscoreTemplateId?: string;
        source?: string;
      }, enrichOnly = false) => {
        const rawCleanCode = String(entry.leagueCode || '').toLowerCase().trim();
        if (!rawCleanCode || rawCleanCode === 'all' || rawCleanCode === 'flashscore' || rawCleanCode === 'melbet') return;
        const normUrl = this.normalizeLeagueBasePath(entry.flashscoreUrl);
        if (isExcludedLeague(rawCleanCode, entry.leagueName, entry.country, normUrl)) return;

        let targetKey = rawCleanCode;
        let prev = merged.get(targetKey);
        if (!prev && enrichOnly && melbetLoaded) {
          const mlMatch =
            findRegisteredMelbetLeague(rawCleanCode, entry.country) ||
            findRegisteredMelbetLeague(entry.leagueName, entry.country);
          if (mlMatch) {
            targetKey = cleanStr(mlMatch.code).toLowerCase();
            prev = merged.get(targetKey);
          }
        }

        if (prev) {
          if (!prev.flashscoreUrl && normUrl) prev.flashscoreUrl = normUrl;
          if (!prev.flashscoreTournamentId && entry.flashscoreTournamentId) prev.flashscoreTournamentId = entry.flashscoreTournamentId;
          if (!prev.flashscoreStageId && entry.flashscoreStageId) prev.flashscoreStageId = entry.flashscoreStageId;
          if (!prev.flashscoreTemplateId && entry.flashscoreTemplateId) prev.flashscoreTemplateId = entry.flashscoreTemplateId;
          if ((!prev.country || prev.country === 'International') && entry.country) prev.country = entry.country;
          if (entry.leagueName && (!prev.leagueName || prev.leagueName === prev.leagueCode)) prev.leagueName = entry.leagueName;
          return;
        }

        if (enrichOnly) return;
        if (melbetLoaded && !melbetOddsService.isLeagueOnMelbet(rawCleanCode, entry.leagueName, entry.country)) return;

        const histCount = matchCountMap.get(rawCleanCode) || 0;
        merged.set(rawCleanCode, {
          leagueKey: rawCleanCode,
          leagueCode: rawCleanCode,
          leagueName: entry.leagueName || rawCleanCode,
          country: entry.country || 'International',
          flashscoreUrl: normUrl || urlMap[rawCleanCode]?.path,
          flashscoreTournamentId: entry.flashscoreTournamentId,
          flashscoreStageId: entry.flashscoreStageId,
          flashscoreTemplateId: entry.flashscoreTemplateId,
          source: entry.source || 'CATALOG',
          archiveMatchesCount: histCount,
        });
      };

      if (melbetLoaded) {
        // Canonical Melbet-only league registry: seed strictly from active Melbet championships
        for (const ml of melbetOddsService.getCachedMelbetLeagues()) {
          const codeKey = cleanStr(ml.code).toLowerCase();
          mergeEntry({
            leagueCode: codeKey,
            leagueName: ml.name,
            country: ml.country,
            flashscoreUrl: urlMap[codeKey]?.path,
            source: 'MELBET',
          });
        }
      } else {
        for (const m of this.getMarqueeLeagues()) {
          mergeEntry({
            leagueCode: m.code,
            leagueName: m.name,
            country: m.country,
            flashscoreUrl: m.url,
            source: 'MARQUEE',
          });
        }
        for (const g of GLOBAL_LEAGUES_DATASET) {
          const c = g.code.toLowerCase();
          mergeEntry({
            leagueCode: c,
            leagueName: g.name,
            country: g.country || 'International',
            flashscoreUrl: urlMap[c]?.path,
            source: 'GLOBAL_DATASET',
          });
        }
      }

      // Enrich Flashscore URLs/IDs from marquee URL map, discovered feeds & upcoming fixtures
      if (melbetLoaded) {
        for (const m of this.getMarqueeLeagues()) {
          mergeEntry(
            {
              leagueCode: m.code,
              leagueName: m.name,
              country: m.country,
              flashscoreUrl: m.url,
              source: 'MARQUEE',
            },
            true
          );
        }
      }

      const discovered = db.getDiscoveredTournamentsFromDb();
      for (const d of discovered) {
        const mapped = this.mapToLeagueCode(d.tournament, d.country);
        const parsed = this.parseCountryAndTournament(d.tournament, d.country);
        mergeEntry(
          {
            leagueCode: (d.leagueCode || mapped.code).toLowerCase(),
            leagueName: parsed.tournament || mapped.name,
            country: parsed.country,
            flashscoreUrl: d.leagueUrl,
            flashscoreTournamentId: d.tournamentId,
            flashscoreStageId: d.tournamentStageId,
            flashscoreTemplateId: d.tournamentTemplateId,
            source: 'DISCOVERED',
          },
          melbetLoaded
        );
      }

      const upcomingList =
        extraUpcoming && extraUpcoming.length > 0
          ? extraUpcoming
          : db.getUpcomingFixtures({ skipSort: true, skipPredictionBlobs: true, limit: 5000 });
      for (const f of upcomingList) {
        if (!f?.league) continue;
        const parsed = this.parseCountryAndTournament(f.leagueName, undefined);
        mergeEntry(
          {
            leagueCode: f.league.toLowerCase(),
            leagueName: parsed.tournament || f.leagueName || f.league,
            country: parsed.country,
            flashscoreUrl: f.leagueUrl,
            source: 'UPCOMING',
          },
          melbetLoaded
        );
      }

      if (merged.size > 0) {
        db.upsertLeagueRegistryBatch(Array.from(merged.values()));
      }

      if (melbetLoaded) {
        db.purgeNonMelbetLeagues(
          (code, leagueName, country, stage) =>
            melbetOddsService.isLeagueOnMelbet(code, leagueName, country, stage),
          new Set(merged.keys())
        );
      }
    } catch (err: any) {
      console.warn('[FlashscoreScraper] seedAndSyncLeagueRegistry notice:', err?.message);
    }
  }

  /**
   * Fetches a Flashscore country football hub page (`/football/{countrySlug}/`) once per country
   * and matches a tournament path (`/football/{country}/{slug}/`) for the given competition.
   */
  public async discoverFlashscoreTournamentPath(
    country?: string,
    leagueName?: string,
    leagueCode?: string
  ): Promise<string | null> {
    if (!isScrapingEnabled()) return null;

    const cleanCode = String(leagueCode || '').toLowerCase().trim();
    const urlMap = this.getKnownStandingsUrlMap();
    if (cleanCode && urlMap[cleanCode]?.path) {
      return urlMap[cleanCode].path;
    }

    if (isSqliteEnabled() && cleanCode) {
      const regHit = db.getLeagueRegistryAll().find((r) => r.leagueCode === cleanCode && r.flashscoreUrl);
      if (regHit?.flashscoreUrl) {
        return this.normalizeLeagueBasePath(regHit.flashscoreUrl) || null;
      }
    }

    const parsed = this.parseCountryAndTournament(leagueName, country);
    let countrySlug = this.slugifySegment(parsed.country);
    if (!countrySlug || countrySlug === 'international' || countrySlug === 'worldwide') {
      const prefix = cleanCode.split('_')[0];
      if (prefix && prefix.length >= 3 && !['e0', 'e1', 'sp1', 'd1', 'd2', 'i1', 'f1', 'n1', 'p1', 'ucl', 'uel'].includes(prefix)) {
        countrySlug = prefix;
      } else {
        countrySlug = 'europe';
      }
    }
    const countryAliases: Record<string, string> = {
      'united-states': 'usa',
      'united-arab-emirates': 'uae',
      'bosnia-herzegovina': 'bosnia-and-herzegovina',
      'czechia': 'czech-republic',
      'korea-republic': 'south-korea',
      'ivory-coast': 'cote-d-ivoire',
      'turkiye': 'turkey',
    };
    countrySlug = countryAliases[countrySlug] || countrySlug;

    const cacheEntry = this.countryHubLinksCache.get(countrySlug);
    let links: Array<{ path: string; slug: string; text: string }> = [];
    if (cacheEntry && Date.now() - cacheEntry.fetchedAt < 30 * 60_000) {
      links = cacheEntry.links;
    } else {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(`https://www.flashscore.com/football/${countrySlug}/`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: controller.signal,
        });
        if (res.ok) {
          const html = await res.text();
          const escapedCountry = countrySlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const linkRegex = new RegExp(
            `href=["'](\\/football\\/${escapedCountry}\\/([a-z0-9-]+)\\/)["'][^>]*>([^<]{0,80})`,
            'gi'
          );
          const seenPaths = new Set<string>();
          let m: RegExpExecArray | null;
          while ((m = linkRegex.exec(html)) !== null) {
            const p = m[1];
            const slug = m[2];
            const text = (m[3] || slug.replace(/-/g, ' ')).trim();
            if (!p || !slug || seenPaths.has(p)) continue;
            seenPaths.add(p);
            links.push({ path: p, slug, text });
          }
          // Fallback bare href scan without anchor text
          if (links.length === 0) {
            const bareRegex = new RegExp(`(\\/football\\/${escapedCountry}\\/([a-z0-9-]+)\\/)`, 'gi');
            while ((m = bareRegex.exec(html)) !== null) {
              const p = m[1];
              const slug = m[2];
              if (!p || !slug || seenPaths.has(p)) continue;
              seenPaths.add(p);
              links.push({ path: p, slug, text: slug.replace(/-/g, ' ') });
            }
          }
          const maxCountryHubEntries = runtimeConstraints.isLowMemoryMode ? 12 : 40;
          if (this.countryHubLinksCache.has(countrySlug)) {
            this.countryHubLinksCache.delete(countrySlug);
          } else if (this.countryHubLinksCache.size >= maxCountryHubEntries) {
            const oldest = this.countryHubLinksCache.keys().next().value;
            if (oldest !== undefined) this.countryHubLinksCache.delete(oldest);
          }
          this.countryHubLinksCache.set(countrySlug, { fetchedAt: Date.now(), links });
        }
      } catch {
        // Non-fatal
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }

    if (links.length === 0) return null;

    const targetName = (parsed.tournament || cleanCode.replace(/_/g, ' ')).trim();
    const targetSlug = this.slugifySegment(targetName);
    const targetTokens = new Set(targetSlug.split('-').filter((t) => t.length >= 2));
    const targetIsWomen = /\b(?:women|fem|frauen|vrouwen|damer|w)\b/i.test(targetName);
    const targetIsYouth = /\b(?:u\d{2}|youth|reserves|junior)\b/i.test(targetName);

    let bestPath: string | null = null;
    let bestScore = 0;

    for (const cand of links) {
      const candStr = `${cand.slug} ${cand.text}`.toLowerCase();
      if (!targetIsWomen && /\b(?:women|feminin|frauen|vrouwen)\b/i.test(candStr)) continue;
      if (!targetIsYouth && /\b(?:u1\d|u2\d|youth|reserves)\b/i.test(candStr)) continue;

      let score = 0;
      if (cand.slug === targetSlug) score = 1000;
      else if (this.slugifySegment(cand.text) === targetSlug) score = 950;
      else {
        const candTokens = new Set(cand.slug.split('-').filter((t) => t.length >= 2));
        let overlap = 0;
        for (const t of targetTokens) {
          if (candTokens.has(t)) overlap++;
        }
        if (overlap > 0 && targetTokens.size > 0) {
          score = (overlap / Math.max(targetTokens.size, candTokens.size)) * 700 + overlap * 40;
        }
        if (cand.slug.includes(targetSlug) || targetSlug.includes(cand.slug)) {
          score = Math.max(score, 500);
        }
      }

      if (score > bestScore && score >= 250) {
        bestScore = score;
        bestPath = cand.path;
      }
    }

    if (bestPath && isSqliteEnabled() && cleanCode) {
      db.upsertLeagueRegistryBatch([
        {
          leagueKey: cleanCode,
          leagueCode: cleanCode,
          leagueName: parsed.tournament || cleanCode,
          country: parsed.country,
          flashscoreUrl: bestPath,
          source: 'HTML_DISCOVERY',
        },
      ]);
    }

    return bestPath;
  }

  /**
   * Scrapes upcoming fixtures directly from a competition's Flashscore `/fixtures/` page
   * so matches missing from the global 7-day daily summary (`f_1_*`) get real Flashscore IDs.
   */
  public async scrapeLeagueUpcomingFixtures(
    baseLeaguePath: string,
    leagueCode: string,
    leagueName?: string,
    country?: string
  ): Promise<{ scrapedCount: number; scheduledMatchIds: string[] }> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || isSimulationLeague(leagueCode, leagueName, country, baseLeaguePath)) {
      return { scrapedCount: 0, scheduledMatchIds: [] };
    }

    const normBase = this.normalizeLeagueBasePath(baseLeaguePath);
    if (!normBase) return { scrapedCount: 0, scheduledMatchIds: [] };

    const fixturesUrl = `https://www.flashscore.com${normBase}fixtures/`;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    try {
      const controller = new AbortController();
      timeout = setTimeout(() => controller.abort(), 5500);
      const res = await fetch(fixturesUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: controller.signal,
      });

      if (!res.ok) return { scrapedCount: 0, scheduledMatchIds: [] };
      const html = await res.text();
      const feedMatch = html.match(/cjs\.initialFeeds\[['"](?:summary-)?fixtures['"]\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);
      const tidMatch = html.match(/(?:["']?tournamentId["']?)\s*:\s*["']([A-Za-z0-9]+)["']/);
      const sidMatch = html.match(/(?:["']?tournamentStageId["']?)\s*:\s*["']([A-Za-z0-9]+)["']/);

      const cleanCode = leagueCode.toLowerCase().trim();
      const parsedComp = this.parseCountryAndTournament(leagueName, country);

      if (!feedMatch?.[1]) {
        if (tidMatch?.[1] && sidMatch?.[1]) {
          db.upsertLeagueRegistryBatch([
            {
              leagueKey: cleanCode,
              leagueCode: cleanCode,
              leagueName: parsedComp.tournament || cleanCode,
              country: parsedComp.country,
              flashscoreUrl: normBase,
              flashscoreTournamentId: tidMatch[1],
              flashscoreStageId: sidMatch[1],
              lastFixturesSyncedAt: new Date().toISOString(),
            },
          ]);
        }
        return { scrapedCount: 0, scheduledMatchIds: [] };
      }

      const rawMatches = parseFeedText(feedMatch[1]);
      const scrapedMatchesForDb: any[] = [];
      const scheduledMatchIds: string[] = [];
      const seenIds = new Set<string>();

      for (const m of rawMatches) {
        if (!m.matchId || seenIds.has(m.matchId)) continue;
        if (['3', '4', '5', '6', '10', '11', '36', '37', '38', '47', '48', '49'].includes(m.statusCode || '')) {
          continue;
        }
        seenIds.add(m.matchId);
        const effTournament = m.tournament && m.tournament !== 'Football Competition' ? m.tournament : (parsedComp.tournament || leagueName || cleanCode);
        const effCountry = m.country && m.country !== 'International' ? m.country : parsedComp.country;
        const mapped = this.mapToLeagueCode(effTournament, effCountry);
        if (isExcludedLeague(mapped.code, mapped.name, effCountry, normBase, effTournament, m.homeTeam, m.awayTeam)) {
          continue;
        }

        const matchDateObj = m.timestamp ? new Date(m.timestamp * 1000) : new Date();
        const year = matchDateObj.getUTCFullYear();
        const month = String(matchDateObj.getUTCMonth() + 1).padStart(2, '0');
        const day = String(matchDateObj.getUTCDate()).padStart(2, '0');
        const dateStr = `${year}-${month}-${day}`;
        const hours = String(matchDateObj.getUTCHours()).padStart(2, '0');
        const minutes = String(matchDateObj.getUTCMinutes()).padStart(2, '0');
        const kickOffTime = `${hours}:${minutes}`;

        scheduledMatchIds.push(m.matchId);
        scrapedMatchesForDb.push({
          matchId: m.matchId,
          stage: effTournament,
          status: m.statusCode === '2' ? 'LIVE' : 'SCHEDULED',
          date: `${dateStr} ${kickOffTime}`,
          country: effCountry,
          leagueName: mapped.name || leagueName || cleanCode,
          home: {
            name: m.homeTeam,
            image: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined,
          },
          away: {
            name: m.awayTeam,
            image: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined,
          },
          result: {
            home: m.homeScore !== undefined ? String(m.homeScore) : undefined,
            away: m.awayScore !== undefined ? String(m.awayScore) : undefined,
          },
          information: [
            { category: 'Source', value: 'Flashscore Competition Fixtures' },
            { category: 'Country', value: effCountry },
            { category: 'Competition', value: mapped.name || leagueName || cleanCode },
          ],
          statistics: m.statistics || [],
        });
      }

      if (scrapedMatchesForDb.length > 0) {
        db.saveFlashscoreScrapedMatches(scrapedMatchesForDb);
      }

      db.upsertLeagueRegistryBatch([
        {
          leagueKey: cleanCode,
          leagueCode: cleanCode,
          leagueName: parsedComp.tournament || cleanCode,
          country: parsedComp.country,
          flashscoreUrl: normBase,
          flashscoreTournamentId: tidMatch?.[1],
          flashscoreStageId: sidMatch?.[1],
          lastFixturesSyncedAt: new Date().toISOString(),
        },
      ]);

      return { scrapedCount: scrapedMatchesForDb.length, scheduledMatchIds };
    } catch {
      return { scrapedCount: 0, scheduledMatchIds: [] };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /**
   * Scrapes completed match results from Flashscore to populate historical database
   */
  async syncHistoricalData(
    daysBack = 7,
    _shouldClear = false,
    options?: { skipUpcomingRefresh?: boolean; skipStandings?: boolean; shouldStop?: () => boolean }
  ): Promise<{ success: boolean; matchesCount: number; message: string }> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) {
      return {
        success: false,
        matchesCount: 0,
        message: 'Load Data is switched off until enabled manually.',
      };
    }
    loggerService.addLog({
      level: 'INFO',
      category: 'SCRAPER',
      source: 'FlashscoreScraperService',
      message: `Starting syncHistoricalData with multi-year archive crawling & active league discovery (daysBack: ${daysBack})`,
    });

    let inserted = 0;
    // Scrape past days down to -7 (Flashscore maximum historical feed range)
    const effectiveDays = Math.min(Math.abs(daysBack), 7);
    const historyDayOffsets: number[] = [];
    for (let d = -effectiveDays; d <= 0; d++) {
      historyDayOffsets.push(d);
    }
    const historicalMatches: HistoricalMatch[] = [];
    const seenHistIds = new Set<string>();
    const discoveredRegistryEntries: Array<{
      leagueKey: string;
      leagueCode: string;
      leagueName: string;
      country?: string;
      flashscoreUrl?: string;
      flashscoreTournamentId?: string;
      flashscoreStageId?: string;
      flashscoreTemplateId?: string;
      source?: string;
    }> = [];
    const seenRegistryKeys = new Set<string>();

    for (const offset of historyDayOffsets) {
      if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) break;
      const feedPath = `f_1_${offset}_3_en_1`;
      const feedText = await this.fetchAndPersistRawFeed(feedPath);
      if (!feedText) continue;

      await melbetOddsService.getActiveMelbetLeagues().catch(() => []);
      const metas = extractTournamentMetadataFromFeed(feedText);
      for (const meta of metas) {
        const mapped = this.mapToLeagueCode(meta.tournament, meta.country);
        if (
          isExcludedLeague(mapped.code, mapped.name, meta.country, meta.leagueUrl, meta.tournament) ||
          !melbetOddsService.isLeagueOnMelbet(mapped.code, mapped.name, meta.country, meta.tournament)
        ) {
          continue;
        }
        const lk = mapped.code.toLowerCase();
        if (!seenRegistryKeys.has(lk)) {
          seenRegistryKeys.add(lk);
          discoveredRegistryEntries.push({
            leagueKey: lk,
            leagueCode: lk,
            leagueName: mapped.name,
            country: meta.country,
            flashscoreUrl: this.normalizeLeagueBasePath(meta.leagueUrl),
            flashscoreTournamentId: meta.tournamentId,
            flashscoreStageId: meta.tournamentStageId,
            flashscoreTemplateId: meta.tournamentTemplateId,
            source: 'FLASHSCORE_HISTORY_FEED',
          });
        }
      }

      const rawMatches = parseFeedText(feedText);
      const finished = rawMatches.filter((m) =>
        m.homeScore !== undefined &&
        m.awayScore !== undefined &&
        (['3', '10', '11', '47', '48', '49'].includes(m.statusCode || '') || (offset < 0 && m.statusCode !== '1' && m.statusCode !== '2'))
      );

      for (const m of finished) {
        if (seenHistIds.has(m.matchId)) continue;
        const { code, name } = this.mapToLeagueCode(m.tournament, m.country);
        if (isSimulationLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam)) {
          continue;
        }
        seenHistIds.add(m.matchId);
        const dateStr =
          m.timestamp && Number.isFinite(m.timestamp) && m.timestamp > 0
            ? normalizeDateStr(getStandardDateStr(new Date(m.timestamp * 1000)))
            : getUtcDateStr(offset);

        const homeScore = m.homeScore!;
        const awayScore = m.awayScore!;
        const ftr = homeScore > awayScore ? 'H' : homeScore < awayScore ? 'A' : 'D';
        const shots = extractShotsFromStatsArray(m.statistics);

        historicalMatches.push({
          id: `fs_hist_${m.matchId}`,
          div: code,
          season: getCurrentSeason(),
          matchDate: dateStr,
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          fthg: homeScore,
          ftag: awayScore,
          ftr,
          hthg: m.homeHtScore !== undefined && Number.isFinite(m.homeHtScore) ? m.homeHtScore : undefined,
          htag: m.awayHtScore !== undefined && Number.isFinite(m.awayHtScore) ? m.awayHtScore : undefined,
          ...shots,
        });
      }
    }

    if (discoveredRegistryEntries.length > 0) {
      db.upsertLeagueRegistryBatch(discoveredRegistryEntries);
    }

    this.seedAndSyncLeagueRegistry();

    // Expanded multi-year completed season results for marquee leagues + top active under-covered leagues
    const archiveTargets: Array<{ path: string; code: string; name: string; country: string; seasons: number }> =
      this.getMarqueeLeagues().map((m) => ({
        path: `${m.url}results/`,
        code: m.code,
        name: m.name,
        country: m.country,
        seasons: 3,
      }));
    const seenArchiveCodes = new Set(archiveTargets.map((t) => t.code.toLowerCase()));

    // Dynamically add up to 16 active upcoming leagues that currently have <25 historical matches
    try {
      const histCountMap = db.getLeagueRegistryMatchCountMap();
      const registryByCode = new Map(db.getLeagueRegistryAll().map((r) => [r.leagueCode.toLowerCase(), r]));
      const activeUpcoming = db.getUpcomingFixtures({ skipSort: true, skipPredictionBlobs: true, limit: 3000 });
      const activeLeagues = new Map<string, { code: string; name: string; count: number; pop: number }>();

      for (const f of activeUpcoming) {
        if (!f.league) continue;
        const c = f.league.toLowerCase().trim();
        if (
          seenArchiveCodes.has(c) ||
          isExcludedLeague(c, f.leagueName, undefined, f.leagueUrl) ||
          !melbetOddsService.isLeagueOnMelbet(c, f.leagueName, undefined, f.stage)
        ) {
          continue;
        }
        const curHist = histCountMap.get(c) || 0;
        if (curHist >= 25) continue;
        const prev = activeLeagues.get(c);
        if (prev) {
          prev.count++;
        } else {
          activeLeagues.set(c, {
            code: c,
            name: f.leagueName || c,
            count: 1,
            pop: getLeaguePopularityScore(f.league, f.leagueName, f.stage),
          });
        }
      }

      const topUnderCovered = Array.from(activeLeagues.values())
        .sort((a, b) => b.pop - a.pop || b.count - a.count)
        .slice(0, 16);

      for (const item of topUnderCovered) {
        if (options?.shouldStop?.()) break;
        const reg = registryByCode.get(item.code);
        let baseUrl = this.normalizeLeagueBasePath(reg?.flashscoreUrl);
        if (!baseUrl) {
          const parsedComp = this.parseCountryAndTournament(item.name, reg?.country);
          baseUrl = (await this.discoverFlashscoreTournamentPath(parsedComp.country, parsedComp.tournament, item.code)) || undefined;
        }
        if (baseUrl) {
          seenArchiveCodes.add(item.code);
          archiveTargets.push({
            path: `${baseUrl}results/`,
            code: item.code,
            name: reg?.leagueName || item.name,
            country: reg?.country || 'International',
            seasons: 2,
          });
        }
      }
    } catch {}

    const archiveRegistryUpdates: Array<{
      leagueKey: string;
      leagueCode: string;
      leagueName: string;
      country?: string;
      flashscoreUrl?: string;
      lastArchiveSyncedAt: string;
      archiveMatchesCount: number;
    }> = [];
    const archiveNowIso = new Date().toISOString();

    const archiveBatchSize = 5;
    for (let i = 0; i < archiveTargets.length; i += archiveBatchSize) {
      if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) break;
      const batch = archiveTargets.slice(i, i + archiveBatchSize);
      await Promise.allSettled(
        batch.map(async (t) => {
          if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) return;
          const archivedMatches = await this.scrapeLeagueArchive(t.path, t.code, t.seasons, false);
          for (const am of archivedMatches) {
            if (!seenHistIds.has(am.id)) {
              seenHistIds.add(am.id);
              historicalMatches.push(am);
            }
          }
          archiveRegistryUpdates.push({
            leagueKey: t.code.toLowerCase(),
            leagueCode: t.code.toLowerCase(),
            leagueName: t.name,
            country: t.country,
            flashscoreUrl: this.normalizeLeagueBasePath(t.path),
            lastArchiveSyncedAt: archiveNowIso,
            archiveMatchesCount: archivedMatches.length,
          });
        })
      );
    }

    if (archiveRegistryUpdates.length > 0 && isSqliteEnabled()) {
      db.upsertLeagueRegistryBatch(archiveRegistryUpdates);
    }

    if (historicalMatches.length > 0 && isSqliteEnabled()) {
      inserted = db.insertHistoricalMatches(historicalMatches);
    }

    // Refresh upcoming fixtures across all multi-day feeds (unless Step 4 will execute it immediately after)
    const upcoming =
      options?.skipUpcomingRefresh || !isScrapingEnabled() || !isSqliteEnabled()
        ? []
        : await this.getUpcomingFixtures(undefined, true);

    // Scrape and save standings for discovered & catalog leagues unless deferred to dedicated Full Sync step
    if (!options?.skipStandings && isScrapingEnabled() && isSqliteEnabled()) {
      await this.syncAllCatalogStandings();
    }

    return {
      success: true,
      matchesCount: Math.max(inserted, historicalMatches.length) + upcoming.length,
      message: `FlashscoreScraping synchronized ${historicalMatches.length} historical results across ${archiveTargets.length} competitions and ${upcoming.length} upcoming fixtures into database.`,
    };
  }

  public resolveFlashscoreMatchId(matchId: string, homeTeam?: string, awayTeam?: string, matchDate?: string): string | null {
    const raw = String(matchId || '').trim();
    const isExplicitMelbet = /^mb_/i.test(raw);
    const isExplicitFlashscore = /^(?:fs_|fs_hist_)/i.test(raw);
    const clean = cleanFixtureId(raw);

    // Real Flashscore IDs are 6-12 char alphanumeric strings (e.g. "hKo3V1Ia", "zm5z7RZa")
    if (isExplicitFlashscore && /^[A-Za-z0-9]{6,12}$/.test(clean)) {
      return clean;
    }
    if (!isExplicitMelbet && /^(?=.*[A-Za-z])[A-Za-z0-9]{6,12}$/.test(clean)) {
      return clean;
    }

    if (isSqliteEnabled()) {
      try {
        let resolvedHome = homeTeam;
        let resolvedAway = awayTeam;
        let resolvedDate = matchDate;
        const directFixture = db.getFixtureById(raw) || db.getFixtureById(clean);
        if (directFixture) {
          if (directFixture.flashscoreId && /^[A-Za-z0-9]{6,12}$/.test(directFixture.flashscoreId)) {
            return directFixture.flashscoreId;
          }
          resolvedHome = resolvedHome || directFixture.homeTeam;
          resolvedAway = resolvedAway || directFixture.awayTeam;
          resolvedDate = resolvedDate || directFixture.matchDate;
        } else if (!resolvedHome || !resolvedAway) {
          const scrapedDirect = db.getFlashscoreScrapedMatchById(raw);
          if (scrapedDirect) {
            resolvedHome = resolvedHome || scrapedDirect.home?.name;
            resolvedAway = resolvedAway || scrapedDirect.away?.name;
            resolvedDate = resolvedDate || (scrapedDirect.date ? scrapedDirect.date.slice(0, 10) : undefined);
          }
        }

        if (resolvedHome && resolvedAway) {
          const matchedFsId = db.findFlashscoreMatchIdByTeams(resolvedHome, resolvedAway, resolvedDate);
          if (matchedFsId) {
            return matchedFsId;
          }
        }

        // Only accept pure-digit IDs if explicitly confirmed as a Flashscore-sourced row
        if (!isExplicitMelbet && /^\d{5,12}$/.test(clean)) {
          const scrapedDirect = db.getFlashscoreScrapedMatchById(clean);
          if (scrapedDirect?.matchId) {
            return cleanFixtureId(String(scrapedDirect.matchId));
          }
          const fsFixture = db.getFixtureById(`fs_${clean}`);
          if (fsFixture && fsFixture.providerId === 'FLASHSCORE') {
            return clean;
          }
        }
      } catch {}
    }

    return null;
  }

  /**
   * Scrapes real Head-to-Head (H2H) match history and recent matches directly from Flashscore detailed feed (df_hh_1_{id})
   */
  async getMatchHeadToHead(
    matchId: string,
    fixtureHomeTeam?: string,
    fixtureAwayTeam?: string,
    competitionContext?: CompetitionContext | string | null
  ): Promise<HeadToHeadMeasurement> {
    let resolvedHome = fixtureHomeTeam;
    let resolvedAway = fixtureAwayTeam;
    let resolvedComp: CompetitionContext | undefined =
      typeof competitionContext === 'string'
        ? { leagueName: competitionContext }
        : competitionContext
        ? { ...competitionContext }
        : undefined;
    if (isSqliteEnabled() && (!resolvedHome || !resolvedAway || !resolvedComp?.leagueName)) {
      const stored = db.getFixtureById(matchId);
      if (stored) {
        resolvedHome = resolvedHome || stored.homeTeam;
        resolvedAway = resolvedAway || stored.awayTeam;
        resolvedComp = {
          div: resolvedComp?.div || stored.league || undefined,
          leagueName: resolvedComp?.leagueName || stored.leagueName || undefined,
          stage: resolvedComp?.stage || stored.stage || undefined,
        };
      } else {
        const scraped = db.getFlashscoreScrapedMatchById(matchId);
        if (scraped) {
          resolvedHome = resolvedHome || scraped.home?.name;
          resolvedAway = resolvedAway || scraped.away?.name;
          resolvedComp = {
            div: resolvedComp?.div || undefined,
            leagueName: resolvedComp?.leagueName || scraped.leagueName || undefined,
            stage: resolvedComp?.stage || scraped.stage || undefined,
          };
        }
      }
    }

    const cleanId = cleanFixtureId(matchId);
    const hCohort = resolveTeamCohort(resolvedHome, resolvedComp);
    const aCohort = resolveTeamCohort(resolvedAway, resolvedComp);
    const dedupKey = `${cleanId}::${hCohort}::${(resolvedHome || '').toLowerCase()}::${aCohort}::${(resolvedAway || '').toLowerCase()}`;
    const existingInFlight = this.inFlightH2HRequests.get(dedupKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const runPromise = this.executeGetMatchHeadToHead(matchId, cleanId, resolvedHome, resolvedAway, resolvedComp).finally(() => {
      if (this.inFlightH2HRequests.get(dedupKey) === runPromise) {
        this.inFlightH2HRequests.delete(dedupKey);
      }
    });
    this.inFlightH2HRequests.set(dedupKey, runPromise);
    return runPromise;
  }

  private async executeGetMatchHeadToHead(
    matchId: string,
    cleanId: string,
    fixtureHomeTeam?: string,
    fixtureAwayTeam?: string,
    competitionContext?: CompetitionContext | string | null
  ): Promise<HeadToHeadMeasurement> {
    const emptyZeroH2H: HeadToHeadMeasurement = {
      parserVersion: H2H_PARSER_VERSION,
      matchesCount: 0,
      homeWins: 0,
      draws: 0,
      awayWins: 0,
      homeGoalsAvg: 0,
      awayGoalsAvg: 0,
      h2hMultiplierHome: 1.0,
      h2hMultiplierAway: 1.0,
      recentH2H: [],
      homeClub: fixtureHomeTeam,
      awayClub: fixtureAwayTeam,
      homeRecentMatches: [],
      awayRecentMatches: [],
    };
    if (!isSqliteEnabled() && !isScrapingEnabled()) {
      return emptyZeroH2H;
    }

    const hasTenRecentEach = (m?: HeadToHeadMeasurement | null): boolean =>
      Boolean(
        m &&
          (m.homeRecentMatches?.length ?? 0) >= 10 &&
          (m.awayRecentMatches?.length ?? 0) >= 10
      );

    const buildHistoricalH2HSupplement = (): HeadToHeadMeasurement | null => {
      if (!isSqliteEnabled() || (!fixtureHomeTeam && !fixtureAwayTeam)) return null;
      const homeHist = fixtureHomeTeam ? db.getTeamHistoricalMatches(fixtureHomeTeam, 20, competitionContext) : [];
      const awayHist = fixtureAwayTeam ? db.getTeamHistoricalMatches(fixtureAwayTeam, 20, competitionContext) : [];
      const directH2H =
        fixtureHomeTeam && fixtureAwayTeam
          ? db.getDirectH2HHistoricalMatches(fixtureHomeTeam, fixtureAwayTeam, 15, competitionContext)
          : [];

      let fallbackMeasurement = buildFallbackH2HFromHistoricalDb(
        fixtureHomeTeam || '',
        fixtureAwayTeam || '',
        homeHist,
        awayHist,
        directH2H,
        { computeSwingMultipliers: true, competitionContext }
      );

      // Also supplement from any previously cached team recent matches in SQLite prediction_measurements_cache
      const homeCachedRecent =
        fixtureHomeTeam && (fallbackMeasurement.homeRecentMatches?.length ?? 0) < 20
          ? db.getTeamRecentMatchesFromCache(fixtureHomeTeam, 20, competitionContext)
          : [];
      const awayCachedRecent =
        fixtureAwayTeam && (fallbackMeasurement.awayRecentMatches?.length ?? 0) < 20
          ? db.getTeamRecentMatchesFromCache(fixtureAwayTeam, 20, competitionContext)
          : [];

      if (homeCachedRecent.length > 0 || awayCachedRecent.length > 0) {
        const cacheSupplement: HeadToHeadMeasurement = {
          parserVersion: H2H_PARSER_VERSION,
          matchesCount: 0,
          homeWins: 0,
          draws: 0,
          awayWins: 0,
          homeGoalsAvg: 0,
          awayGoalsAvg: 0,
          h2hMultiplierHome: 1.0,
          h2hMultiplierAway: 1.0,
          recentH2H: [],
          homeClub: fixtureHomeTeam,
          awayClub: fixtureAwayTeam,
          homeRecentMatches: homeCachedRecent,
          awayRecentMatches: awayCachedRecent,
        };
        fallbackMeasurement =
          mergeH2HMeasurements(fallbackMeasurement, cacheSupplement, fixtureHomeTeam, fixtureAwayTeam) ||
          fallbackMeasurement;
      }

      if (isPopulatedH2HMeasurement(fallbackMeasurement)) {
        return fallbackMeasurement;
      }
      return null;
    };

    const fsMatchId = this.resolveFlashscoreMatchId(matchId, fixtureHomeTeam, fixtureAwayTeam);

    const persistH2H = (m: HeadToHeadMeasurement): void => {
      if (!isSqliteEnabled() || !isPopulatedH2HMeasurement(m)) return;
      if (cleanId) db.savePredictionMeasurement(cleanId, m);
      if (matchId && cleanFixtureId(matchId) !== cleanId) {
        db.savePredictionMeasurement(matchId, m);
      }
      if (fsMatchId && fsMatchId !== cleanId) {
        db.savePredictionMeasurement(fsMatchId, m);
      }
    };

    // Check DB first (including paired cross-provider IDs and team-pair alignment)
    const existing = isSqliteEnabled()
      ? db.getPredictionMeasurement(matchId, fixtureHomeTeam, fixtureAwayTeam)
      : null;
    const rawStored = isSqliteEnabled()
      ? db.getRawFeed(cleanId, true, fsMatchId ? [fsMatchId] : undefined)
      : null;
    const hasRawH2HFeed = Boolean(
      rawStored && rawStored.rawText && (rawStored.rawText.includes('KB÷') || rawStored.rawText.includes('KC÷'))
    );

    if (
      existing &&
      (existing.parserVersion || 0) >= H2H_PARSER_VERSION &&
      (hasTenRecentEach(existing) || hasRawH2HFeed || !isScrapingEnabled())
    ) {
      if (!hasTenRecentEach(existing) || (existing.recentH2H?.length ?? 0) === 0) {
        const supplement = buildHistoricalH2HSupplement();
        const enriched = mergeH2HMeasurements(existing, supplement, fixtureHomeTeam, fixtureAwayTeam);
        if (enriched && isPopulatedH2HMeasurement(enriched)) {
          persistH2H(enriched);
          return enriched;
        }
      }
      persistH2H(existing);
      return existing;
    }

    try {
      let feedText: string | null = hasRawH2HFeed ? rawStored!.rawText : null;
      if (feedText) {
        loggerService.addLog({
          level: 'INFO',
          category: 'DATABASE',
          source: 'FlashscoreScraper',
          message: `Loaded raw H2H feed from local SQLite database for match ${fsMatchId || cleanId}`,
        });
      }

      if (fsMatchId && !feedText && isScrapingEnabled()) {
        try {
          const fetched = await this.fetchFlashscoreFeed(`df_hh_1_${fsMatchId}`);
          if (fetched && (fetched.includes('KB÷') || fetched.includes('KC÷'))) {
            feedText = fetched;
            if (isSqliteEnabled()) {
              db.saveRawFeedData(fsMatchId, `df_hh_1_${fsMatchId}`, feedText);
            }
            loggerService.addLog({
              level: 'INFO',
              category: 'SCRAPER',
              source: 'FlashscoreScraper',
              message: `Fetched fresh H2H feed from Flashscore network for resolved match ID ${fsMatchId} (original: ${cleanId})`,
            });
          }
        } catch {
          // Continue to historical database fallback
        }
      }

      if (feedText) {
        const parsed = parseHeadToHeadFeedText(feedText, fsMatchId || cleanId, fixtureHomeTeam, fixtureAwayTeam, competitionContext);
        if (parsed && isPopulatedH2HMeasurement(parsed)) {
          let measurement = parsed;
          if (!hasTenRecentEach(parsed) || (parsed.recentH2H?.length ?? 0) === 0) {
            const supplement = buildHistoricalH2HSupplement();
            measurement = mergeH2HMeasurements(parsed, supplement, fixtureHomeTeam, fixtureAwayTeam) || parsed;
          }
          persistH2H(measurement);

          loggerService.addLog({
            level: 'INFO',
            category: 'SCRAPER',
            source: 'FlashscoreScraper',
            message: `Scraped H2H for ${measurement.homeClub || fixtureHomeTeam} vs ${measurement.awayClub || fixtureAwayTeam}: ${measurement.matchesCount} meetings found`,
          });

          return measurement;
        }
      }
    } catch {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `H2H feed unavailable for match ${cleanId} (${fixtureHomeTeam || 'Home'} vs ${fixtureAwayTeam || 'Away'}) - using baseline head-to-head`,
      });
    }

    // Fallback: Merge existing partial cache (if any) with DB historical/scraped/cache matches
    const fallbackMeasurement = buildHistoricalH2HSupplement();
    const mergedFallback = mergeH2HMeasurements(
      existing,
      fallbackMeasurement,
      fixtureHomeTeam,
      fixtureAwayTeam
    );

    if (mergedFallback && isPopulatedH2HMeasurement(mergedFallback)) {
      persistH2H(mergedFallback);
      return mergedFallback;
    }

    // Zero encounters between teams in real records directly from Flashscore feed (never persist empty cache)
    return emptyZeroH2H;
  }

  /**
   * Prefetches and persists H2H & recent form for upcoming matches.
   * Matches with a resolved Flashscore ID fetch remote `df_hh_1_` + local supplements;
   * matches without a resolved Flashscore ID still build & persist local historical/team-cache H2H supplements.
   */
  async prefetchH2HForUpcomingFixtures(
    upcoming: Fixture[],
    limit = 140,
    concurrency = 6,
    shouldStop?: () => boolean,
    options?: { allowLocalFallback?: boolean }
  ): Promise<number> {
    if (!isSqliteEnabled() || !upcoming || upcoming.length === 0 || shouldStop?.()) return 0;

    const allowRemote = isScrapingEnabled();
    const allowLocalFallback = options?.allowLocalFallback ?? true;
    const existingH2H = db.getAllPredictionMeasurements();
    const seenResolvedFsIds = new Set<string>();
    const remoteCandidates: Array<{ fixture: Fixture; fsId: string }> = [];
    const localOnlyCandidates: Fixture[] = [];

    const sortedUpcoming = [...upcoming]
      .filter((f) => f?.id && f.status !== 'FINISHED' && f.status !== 'CANCELLED' && f.status !== 'POSTPONED')
      .sort((a, b) => {
        const popA = getLeaguePopularityScore(a.league, a.leagueName, a.stage);
        const popB = getLeaguePopularityScore(b.league, b.leagueName, b.stage);
        if (popA !== popB) return popB - popA;
        return getFixtureSortableDateTime(a) - getFixtureSortableDateTime(b);
      });

    for (const f of sortedUpcoming) {
      const cleanId = cleanFixtureId(f.id);
      if (!cleanId) continue;
      const cached = existingH2H.get(cleanId) || existingH2H.get(f.id);
      if (cached && (cached.parserVersion ?? 0) >= H2H_PARSER_VERSION && isPopulatedH2HMeasurement(cached)) {
        continue;
      }
      const resolvedFsId = this.resolveFlashscoreMatchId(f.id, f.homeTeam, f.awayTeam, f.matchDate);
      if (resolvedFsId) {
        const cachedByFs = existingH2H.get(resolvedFsId);
        if (cachedByFs && (cachedByFs.parserVersion ?? 0) >= H2H_PARSER_VERSION && isPopulatedH2HMeasurement(cachedByFs)) {
          db.savePredictionMeasurement(cleanId, cachedByFs);
          continue;
        }
        if (seenResolvedFsIds.has(resolvedFsId)) continue;
        seenResolvedFsIds.add(resolvedFsId);
        remoteCandidates.push({ fixture: f, fsId: resolvedFsId });
      } else if (allowLocalFallback) {
        localOnlyCandidates.push(f);
      }
    }

    const cappedRemote = limit > 0 ? remoteCandidates.slice(0, limit) : remoteCandidates;
    let count = 0;

    if (allowRemote && cappedRemote.length > 0) {
      const batchSize = Math.max(1, Math.min(8, concurrency));
      for (let i = 0; i < cappedRemote.length; i += batchSize) {
        if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) break;
        const slice = cappedRemote.slice(i, i + batchSize);
        const settled = await Promise.allSettled(
          slice.map(async ({ fixture }) => {
            if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) return false;
            const res = await this.getMatchHeadToHead(fixture.id, fixture.homeTeam, fixture.awayTeam);
            return isPopulatedH2HMeasurement(res);
          })
        );
        for (const r of settled) {
          if (r.status === 'fulfilled' && r.value) count++;
        }
      }
    }

    // Build local historical + team-cache H2H for fixtures without a Flashscore ID (pure SQLite, zero network)
    if (allowLocalFallback && localOnlyCandidates.length > 0 && !shouldStop?.()) {
      const localCap = limit > 0 ? Math.max(limit * 2, 350) : localOnlyCandidates.length;
      const localSlice = localOnlyCandidates.slice(0, localCap);
      const localBatch: Array<{ fixtureId: string; h2h: HeadToHeadMeasurement }> = [];

      for (let i = 0; i < localSlice.length; i++) {
        if (!isSqliteEnabled() || shouldStop?.()) break;
        const f = localSlice[i];
        const cleanId = cleanFixtureId(f.id);
        if (!cleanId) continue;

        const compCtx: CompetitionContext = { div: f.league, leagueName: f.leagueName, stage: f.stage };
        const homeHist = f.homeTeam ? db.getTeamHistoricalMatches(f.homeTeam, 20, compCtx) : [];
        const awayHist = f.awayTeam ? db.getTeamHistoricalMatches(f.awayTeam, 20, compCtx) : [];
        const directH2H = f.homeTeam && f.awayTeam ? db.getDirectH2HHistoricalMatches(f.homeTeam, f.awayTeam, 15, compCtx) : [];
        let meas = buildFallbackH2HFromHistoricalDb(
          f.homeTeam || '',
          f.awayTeam || '',
          homeHist,
          awayHist,
          directH2H,
          { computeSwingMultipliers: true, competitionContext: compCtx }
        );
        const homeCached = f.homeTeam && (meas.homeRecentMatches?.length ?? 0) < 20 ? db.getTeamRecentMatchesFromCache(f.homeTeam, 20, compCtx) : [];
        const awayCached = f.awayTeam && (meas.awayRecentMatches?.length ?? 0) < 20 ? db.getTeamRecentMatchesFromCache(f.awayTeam, 20, compCtx) : [];
        if (homeCached.length > 0 || awayCached.length > 0) {
          meas =
            mergeH2HMeasurements(
              meas,
              {
                parserVersion: H2H_PARSER_VERSION,
                matchesCount: 0,
                homeWins: 0,
                draws: 0,
                awayWins: 0,
                homeGoalsAvg: 0,
                awayGoalsAvg: 0,
                h2hMultiplierHome: 1.0,
                h2hMultiplierAway: 1.0,
                recentH2H: [],
                homeClub: f.homeTeam,
                awayClub: f.awayTeam,
                homeRecentMatches: homeCached,
                awayRecentMatches: awayCached,
              },
              f.homeTeam,
              f.awayTeam
            ) || meas;
        }
        if (isPopulatedH2HMeasurement(meas)) {
          localBatch.push({ fixtureId: cleanId, h2h: meas });
          count++;
        }
        if ((i & 15) === 15) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }

      if (localBatch.length > 0) {
        db.savePredictionMeasurementsBatch(localBatch);
      }
    }

    return count;
  }

  /**
   * Batch-prefetches tactical summary metadata (missing players, injuries/suspensions, referee, venue)
   * for imminent unstarted fixtures within the horizon (default 48h, configurable via options)
   * and persists merged `information` in SQLite.
   */
  async prefetchTacticalSummariesForUpcomingFixtures(
    upcoming: Fixture[],
    limit = 80,
    concurrency = 6,
    shouldStopOrOpts?: (() => boolean) | { shouldStop?: () => boolean; horizonHours?: number }
  ): Promise<number> {
    const shouldStop = typeof shouldStopOrOpts === 'function' ? shouldStopOrOpts : shouldStopOrOpts?.shouldStop;
    const horizonHours = typeof shouldStopOrOpts === 'object' && shouldStopOrOpts?.horizonHours ? shouldStopOrOpts.horizonHours : 48;
    if (!isScrapingEnabled() || !isSqliteEnabled() || !upcoming || upcoming.length === 0 || shouldStop?.()) return 0;

    const nowMs = Date.now();
    const horizonMs = nowMs + horizonHours * 3600_000;
    const hasTacticalMetadata = (info?: Array<{ category: string; value: string }>) => {
      if (!Array.isArray(info) || info.length === 0) return false;
      const cats = new Set(info.map((x) => String(x?.category || '').toLowerCase()));
      return cats.has('missing players') || (cats.has('referee') && cats.has('venue'));
    };

    const sortedCandidates = upcoming
      .filter((f) => {
        if (!f?.id) return false;
        if (f.status === 'FINISHED' || f.status === 'CANCELLED' || f.status === 'POSTPONED') return false;
        if (hasTacticalMetadata(f.information)) return false;
        const dt = getFixtureSortableDateTime(f);
        if (Number.isFinite(dt) && dt > horizonMs) return false;
        return Boolean(this.resolveFlashscoreMatchId(f.id, f.homeTeam, f.awayTeam, f.matchDate));
      })
      .sort((a, b) => {
        const popA = getLeaguePopularityScore(a.league, a.leagueName, a.stage);
        const popB = getLeaguePopularityScore(b.league, b.leagueName, b.stage);
        if (popA !== popB) return popB - popA;
        return getFixtureSortableDateTime(a) - getFixtureSortableDateTime(b);
      });

    const candidates = limit > 0 ? sortedCandidates.slice(0, limit) : sortedCandidates;
    if (candidates.length === 0) return 0;

    const batchSize = Math.max(1, Math.min(8, concurrency));
    const updatesToPersist: Array<{ id: string; information: Array<{ category: string; value: string }> }> = [];

    for (let i = 0; i < candidates.length; i += batchSize) {
      if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) break;
      const slice = candidates.slice(i, i + batchSize);
      const settled = await Promise.allSettled(
        slice.map(async (f) => {
          if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) return null;
          const cleanId = cleanFixtureId(f.id);
          const tactical = await this.getMatchTacticalSummary(cleanId, f.homeTeam, f.awayTeam);
          if (!tactical || tactical.information.length === 0) return null;

          const existingInfo = Array.isArray(f.information) ? [...f.information] : [];
          for (const entry of tactical.information) {
            const existsSame = existingInfo.some(
              (x) =>
                x.category.toLowerCase() === entry.category.toLowerCase() &&
                x.value.toLowerCase() === entry.value.toLowerCase()
            );
            if (!existsSame) {
              existingInfo.push(entry);
            }
          }
          f.information = existingInfo;
          return { id: f.id, information: existingInfo };
        })
      );

      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) {
          updatesToPersist.push(r.value);
        }
      }
    }

    if (updatesToPersist.length > 0 && isSqliteEnabled()) {
      db.updateUpcomingFixturesInformationBatch(updatesToPersist);
      loggerService.addLog({
        level: 'INFO',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Prefetched tactical summaries (absences/referee/venue) for ${updatesToPersist.length}/${candidates.length} imminent fixtures`,
      });
    }

    return updatesToPersist.length;
  }

  /**
   * Queries Flashscore full-match statistics feed (df_st_1_<cleanId>) with short timeout
   * bypassing the global circuit breaker so individual missing feeds never stall bulk pipelines.
   */
  public async fetchMatchStatisticsFeed(matchId: string): Promise<{
    statistics: Array<{ category: string; homeValue: string; awayValue: string }>;
    hs?: number;
    asShots?: number;
    hst?: number;
    ast?: number;
  } | null> {
    if (!isScrapingEnabled()) return null;
    const cleanId = cleanFixtureId(matchId);
    if (!cleanId) return null;

    const urls = [
      `${FLASHSCORE_FEED_BASE}/df_st_1_${cleanId}`,
      `${FLASHSCORE_NINJA_BASE}/df_st_1_${cleanId}`,
    ];

    for (const url of urls) {
      let timeout: NodeJS.Timeout | null = null;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(url, {
          headers: {
            'x-fsign': FSIGN_HEADER,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Referer': 'https://www.flashscore.com/',
            'Origin': 'https://www.flashscore.com',
            'X-Requested-With': 'XMLHttpRequest',
            'Accept': '*/*',
          },
          signal: controller.signal,
        });
        if (!res.ok) continue;
        const text = await res.text();
        if (!text || (!text.includes('SG÷') && !text.includes('SH÷'))) continue;
        const parsed = parseMatchStatisticsFeedText(text);
        if (parsed.statistics.length > 0) {
          return parsed;
        }
      } catch {
        // try alternate mirror
      } finally {
        if (timeout) {
          clearTimeout(timeout);
          timeout = null;
        }
      }
    }

    return null;
  }

  /**
   * Enriches recent finished matches (last 90d) of teams with upcoming fixtures using df_st_1_ shot telemetry
   * so ApexEngine's shot-quality xG model activates on live scraped matches.
   */
  public async enrichHistoricalShotStatsForUpcomingTeams(
    upcoming: Fixture[],
    limit = 70,
    concurrency = 6,
    shouldStopOrOpts?: (() => boolean) | { shouldStop?: () => boolean; fixtureWindowLimit?: number }
  ): Promise<number> {
    const shouldStop = typeof shouldStopOrOpts === 'function' ? shouldStopOrOpts : shouldStopOrOpts?.shouldStop;
    const fixtureWindowLimit =
      typeof shouldStopOrOpts === 'object' && shouldStopOrOpts?.fixtureWindowLimit !== undefined
        ? shouldStopOrOpts.fixtureWindowLimit
        : 120;
    if (!isScrapingEnabled() || !isSqliteEnabled() || !upcoming || upcoming.length === 0 || shouldStop?.()) return 0;

    const sortedUpcoming = upcoming
      .filter((f) => f.status !== 'FINISHED' && f.status !== 'CANCELLED' && f.status !== 'POSTPONED')
      .sort((a, b) => {
        const popA = getLeaguePopularityScore(a.league, a.leagueName, a.stage);
        const popB = getLeaguePopularityScore(b.league, b.leagueName, b.stage);
        if (popA !== popB) return popB - popA;
        return getFixtureSortableDateTime(a) - getFixtureSortableDateTime(b);
      });

    const prioritizedUpcoming = fixtureWindowLimit > 0 ? sortedUpcoming.slice(0, fixtureWindowLimit) : sortedUpcoming;

    const teamNames = Array.from(
      new Set(prioritizedUpcoming.flatMap((f) => [f.homeTeam, f.awayTeam]).filter(Boolean))
    );
    if (teamNames.length === 0) return 0;

    const effectiveLimit = limit > 0 ? limit : 1000;
    const missingTargets = db.getRecentFinishedMatchesMissingShotsForTeams(teamNames, effectiveLimit);
    if (missingTargets.length === 0) return 0;

    const updates: Array<{
      matchId: string;
      hs?: number;
      asShots?: number;
      hst?: number;
      ast?: number;
      statistics?: Array<{ category: string; homeValue?: string; awayValue?: string }>;
    }> = [];
    const batchSize = Math.max(1, Math.min(8, concurrency));

    for (let i = 0; i < missingTargets.length; i += batchSize) {
      if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) break;
      const slice = missingTargets.slice(i, i + batchSize);
      const settled = await Promise.allSettled(
        slice.map(async (item) => {
          if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) return null;
          const parsed = await this.fetchMatchStatisticsFeed(item.matchId);
          if (!parsed || (parsed.hs === undefined && parsed.hst === undefined && parsed.statistics.length === 0)) {
            return null;
          }
          return {
            matchId: item.matchId,
            hs: parsed.hs,
            asShots: parsed.asShots,
            hst: parsed.hst,
            ast: parsed.ast,
            statistics: parsed.statistics,
          };
        })
      );
      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) {
          updates.push(r.value);
        }
      }
    }

    if (updates.length > 0 && isSqliteEnabled()) {
      db.updateHistoricalAndScrapedShotStatsBatch(updates);
      loggerService.addLog({
        level: 'INFO',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Enriched shot telemetry (df_st_1_) for ${updates.length}/${missingTargets.length} recent finished matches`,
      });
    }

    return updates.length;
  }

  /**
   * Scrapes match summary / lineups feed (df_li_1_{id} / df_su_1_{id}) for missing players,
   * injuries/suspensions, referee, and venue metadata.
   */
  async getMatchTacticalSummary(
    matchId: string,
    homeTeam?: string,
    awayTeam?: string
  ): Promise<{
    information: Array<{ category: string; value: string }>;
    homeMissingCount: number;
    awayMissingCount: number;
  }> {
    const cleanId = String(matchId || '').replace(/^fs_/, '').replace(/^hist_/, '').trim();
    const empty = { information: [], homeMissingCount: 0, awayMissingCount: 0 };
    if (!cleanId || !isScrapingEnabled()) return empty;

    const fsMatchId = this.resolveFlashscoreMatchId(cleanId, homeTeam, awayTeam);
    if (!fsMatchId) return empty;

    try {
      const [lineupFeed, summaryFeed] = await Promise.all([
        this.fetchFlashscoreFeed(`df_li_1_${fsMatchId}`).catch(() => null),
        this.fetchFlashscoreFeed(`df_su_1_${fsMatchId}`).catch(() => null),
      ]);

      const info: Array<{ category: string; value: string }> = [];
      let homeMissingCount = 0;
      let awayMissingCount = 0;

      if (lineupFeed) {
        const sections = lineupFeed.split('~');
        let inMissingSection = false;
        let activeSide: 'HOME' | 'AWAY' | null = null;
        const missingHomeNames: string[] = [];
        const missingAwayNames: string[] = [];

        for (const sec of sections) {
          if (!sec) continue;
          if (/missing players|injured|suspensions|will not play/i.test(sec)) {
            inMissingSection = true;
          } else if (/starting lineups|substitutes|coaches/i.test(sec)) {
            inMissingSection = false;
          }

          const pairs = sec.split('¬');
          let playerName = '';
          let teamFlag = '';
          let reason = '';
          for (const p of pairs) {
            const idx = p.indexOf('÷');
            if (idx <= 0) continue;
            const k = p.slice(0, idx);
            const v = p.slice(idx + 1).trim();
            if (k === 'LC' || k === 'LE') {
              if (v === '1') activeSide = 'HOME';
              else if (v === '2') activeSide = 'AWAY';
            } else if (k === 'LI' || k === 'NM' || k === 'LJ') {
              playerName = v;
            } else if (k === 'LM' || k === 'LP' || k === 'LN') {
              reason = v;
            } else if (k === 'LA') {
              teamFlag = v;
            }
          }

          if (inMissingSection && playerName && playerName.length >= 2) {
            const label = reason ? `${playerName} (${reason})` : playerName;
            if (teamFlag === '2' || activeSide === 'AWAY') {
              if (missingAwayNames.length < 11) missingAwayNames.push(label);
            } else {
              if (missingHomeNames.length < 11) missingHomeNames.push(label);
            }
          }
        }

        homeMissingCount = missingHomeNames.length;
        awayMissingCount = missingAwayNames.length;

        if (missingHomeNames.length > 0 && homeTeam) {
          info.push({
            category: 'Missing Players',
            value: `${homeTeam}: ${missingHomeNames.slice(0, 5).join(', ')}`,
          });
        }
        if (missingAwayNames.length > 0 && awayTeam) {
          info.push({
            category: 'Missing Players',
            value: `${awayTeam}: ${missingAwayNames.slice(0, 5).join(', ')}`,
          });
        }
      }

      if (summaryFeed) {
        const pairs = summaryFeed.split(/[¬~]/);
        for (const p of pairs) {
          const idx = p.indexOf('÷');
          if (idx <= 0) continue;
          const k = p.slice(0, idx);
          const v = p.slice(idx + 1).trim();
          if (!v) continue;
          if (k === 'MG' && !info.some((x) => x.category === 'Referee')) {
            info.push({ category: 'Referee', value: v });
          } else if (k === 'MF' && !info.some((x) => x.category === 'Venue')) {
            info.push({ category: 'Venue', value: v });
          }
        }
      }

      return { information: info, homeMissingCount, awayMissingCount };
    } catch {
      return empty;
    }
  }

  private normalizeLeagueBasePath(rawPath?: string): string | undefined {
    if (!rawPath) return undefined;
    let clean = rawPath.trim();
    if (!clean) return undefined;
    clean = clean.replace(/^https?:\/\/[^/]+/i, '');
    if (!clean.startsWith('/')) clean = `/${clean}`;
    clean = clean.replace(/\/(?:standings|results|fixtures|archive)\/?$/i, '/');
    if (!clean.endsWith('/')) clean = `${clean}/`;
    return clean.startsWith('/football/') ? clean : undefined;
  }

  private getKnownStandingsUrlMap(): Record<string, { path: string; name: string; country: string }> {
    return {
      'europe_champions_league': { path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
      'europe_champions_league_league_phase': { path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
      'europe_uefa_champions_league': { path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
      'ucl': { path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
      'europe_europa_league': { path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
      'europe_uefa_europa_league': { path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
      'europe_europa_league_league_phase': { path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
      'uel': { path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
      'europe_uefa_conference_league': { path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
      'europe_conference_league_league_phase': { path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
      'ucol': { path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
      'uecl': { path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
      'england_premier_league': { path: '/football/england/premier-league/', name: 'Premier League', country: 'England' },
      'e0': { path: '/football/england/premier-league/', name: 'Premier League', country: 'England' },
      'england_championship': { path: '/football/england/championship/', name: 'EFL Championship', country: 'England' },
      'e1': { path: '/football/england/championship/', name: 'EFL Championship', country: 'England' },
      'spain_la_liga': { path: '/football/spain/laliga/', name: 'La Liga', country: 'Spain' },
      'spain_laliga': { path: '/football/spain/laliga/', name: 'La Liga', country: 'Spain' },
      'sp1': { path: '/football/spain/laliga/', name: 'La Liga', country: 'Spain' },
      'spain_la_liga_2': { path: '/football/spain/laliga2/', name: 'LaLiga2', country: 'Spain' },
      'spain_laliga2': { path: '/football/spain/laliga2/', name: 'LaLiga2', country: 'Spain' },
      'germany_bundesliga': { path: '/football/germany/bundesliga/', name: 'Bundesliga', country: 'Germany' },
      'd1': { path: '/football/germany/bundesliga/', name: 'Bundesliga', country: 'Germany' },
      'germany_2_bundesliga': { path: '/football/germany/2-bundesliga/', name: '2. Bundesliga', country: 'Germany' },
      'd2': { path: '/football/germany/2-bundesliga/', name: '2. Bundesliga', country: 'Germany' },
      'italy_serie_a': { path: '/football/italy/serie-a/', name: 'Serie A', country: 'Italy' },
      'i1': { path: '/football/italy/serie-a/', name: 'Serie A', country: 'Italy' },
      'italy_serie_b': { path: '/football/italy/serie-b/', name: 'Serie B', country: 'Italy' },
      'france_ligue_1': { path: '/football/france/ligue-1/', name: 'Ligue 1', country: 'France' },
      'f1': { path: '/football/france/ligue-1/', name: 'Ligue 1', country: 'France' },
      'france_ligue_2': { path: '/football/france/ligue-2/', name: 'Ligue 2', country: 'France' },
      'netherlands_eredivisie': { path: '/football/netherlands/eredivisie/', name: 'Eredivisie', country: 'Netherlands' },
      'n1': { path: '/football/netherlands/eredivisie/', name: 'Eredivisie', country: 'Netherlands' },
      'nl1': { path: '/football/netherlands/eredivisie/', name: 'Eredivisie', country: 'Netherlands' },
      'portugal_primeira_liga': { path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
      'portugal_liga_portugal': { path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
      'p1': { path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
      'po1': { path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
      'turkey_super_lig': { path: '/football/turkey/super-lig/', name: 'Süper Lig', country: 'Turkey' },
      'belgium_jupiler_pro_league': { path: '/football/belgium/jupiler-pro-league/', name: 'Jupiler Pro League', country: 'Belgium' },
      'scotland_premiership': { path: '/football/scotland/premiership/', name: 'Premiership', country: 'Scotland' },
      'austria_bundesliga': { path: '/football/austria/bundesliga/', name: 'Bundesliga', country: 'Austria' },
      'switzerland_super_league': { path: '/football/switzerland/super-league/', name: 'Super League', country: 'Switzerland' },
      'denmark_superliga': { path: '/football/denmark/superliga/', name: 'Superliga', country: 'Denmark' },
      'norway_eliteserien': { path: '/football/norway/eliteserien/', name: 'Eliteserien', country: 'Norway' },
      'sweden_allsvenskan': { path: '/football/sweden/allsvenskan/', name: 'Allsvenskan', country: 'Sweden' },
      'greece_super_league': { path: '/football/greece/super-league/', name: 'Super League', country: 'Greece' },
      'poland_ekstraklasa': { path: '/football/poland/ekstraklasa/', name: 'Ekstraklasa', country: 'Poland' },
      'mexico_liga_mx': { path: '/football/mexico/liga-mx/', name: 'Liga MX', country: 'Mexico' },
      'argentina_liga_profesional': { path: '/football/argentina/torneo-betano/', name: 'Torneo Betano', country: 'Argentina' },
      'japan_j1_league': { path: '/football/japan/j1-league/', name: 'J1 League', country: 'Japan' },
      'south_korea_k_league_1': { path: '/football/south-korea/k-league-1/', name: 'K League 1', country: 'South Korea' },
    };
  }

  /**
   * Queries Flashscore's official standings feed (`to_<tournamentId>_<tournamentStageId>_1`) directly.
   * Bypasses the global circuit breaker so individual empty/404 cup stages never stall batch sync.
   */
  private async fetchDirectStandingsFeed(
    tournamentId: string,
    tournamentStageId: string
  ): Promise<string | null> {
    if (!isScrapingEnabled() || !tournamentId || !tournamentStageId) return null;
    const path = `to_${tournamentId.trim()}_${tournamentStageId.trim()}_1`;
    const urls = [
      `${FLASHSCORE_NINJA_BASE}/${path}`,
      `https://global.flashscore.ninja/2/x/feed/${path}`,
      `${FLASHSCORE_FEED_BASE}/${path}`,
    ];

    for (const url of urls) {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(url, {
          headers: {
            'x-fsign': FSIGN_HEADER,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Referer': 'https://www.flashscore.com/',
            'Origin': 'https://www.flashscore.com',
            'X-Requested-With': 'XMLHttpRequest',
            'Accept': '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: controller.signal,
        });

        if (res.status === 404) return null;
        if (!res.ok) continue;

        const text = await res.text();
        if (!text || isPredominantlyCyrillicFeed(text)) continue;
        if (text.includes('TR÷') || text.includes('¬TR÷')) {
          return text;
        }
        // Valid 200 with no TR÷ means knockout cup / no standings table available on this stage
        return null;
      } catch {
        // Try next mirror
      } finally {
        if (timeout) {
          clearTimeout(timeout);
          timeout = null;
        }
      }
    }

    return null;
  }

  /**
   * Fetches Flashscore standings HTML page to extract window.leaguePageHeaderData IDs (or inline initialFeeds)
   * when tournamentId/tournamentStageId were not already present in daily feeds.
   */
  private async resolveStandingsIdsFromHtml(standingsPath: string): Promise<{
    tournamentId?: string;
    tournamentStageId?: string;
    initialFeed?: string;
  } | null> {
    if (!isScrapingEnabled()) return null;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    try {
      const cleanPath = standingsPath.endsWith('/standings/')
        ? standingsPath
        : `${standingsPath.replace(/\/$/, '')}/standings/`;
      const pageUrl = `https://www.flashscore.com${cleanPath}`;
      const controller = new AbortController();
      timeout = setTimeout(() => controller.abort(), 6500);

      const res = await fetch(pageUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: controller.signal,
      });

      if (!res.ok) return null;
      const html = await res.text();

      const standingsMatch = html.match(/cjs\.initialFeeds\['standings'\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);
      const initialFeed = standingsMatch?.[1] && !isPredominantlyCyrillicFeed(standingsMatch[1]) ? standingsMatch[1] : undefined;

      const tidMatch = html.match(/(?:["']?tournamentId["']?)\s*:\s*["']([A-Za-z0-9]+)["']/);
      const sidMatch = html.match(/(?:["']?tournamentStageId["']?)\s*:\s*["']([A-Za-z0-9]+)["']/);

      if (!initialFeed && (!tidMatch?.[1] || !sidMatch?.[1])) {
        return null;
      }

      return {
        tournamentId: tidMatch?.[1],
        tournamentStageId: sidMatch?.[1],
        initialFeed,
      };
    } catch {
      return null;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
    }
  }

  /**
   * Scrapes official Flashscore standings via `to_<ZE>_<ZC>_1` or HTML `leaguePageHeaderData`
   * and persists multi-group tables in SQLite. Zero fabricated/manual calculations.
   */
  async fetchAndSaveLeagueStandings(
    targetInput:
      | string
      | {
          leagueCode: string;
          leagueName?: string;
          country?: string;
          leagueUrl?: string;
          tournamentId?: string;
          tournamentStageId?: string;
        }
  ): Promise<LeagueStandingTable | null> {
    if (!isScrapingEnabled() || !isSqliteEnabled()) return null;
    const rawCode = typeof targetInput === 'string' ? targetInput : targetInput.leagueCode;
    const cleanCode = String(rawCode || '')
      .toLowerCase()
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    if (!cleanCode) return null;

    const urlMap = this.getKnownStandingsUrlMap();
    const mappedUrlInfo = urlMap[cleanCode];

    const regEntry = db.getLeagueRegistryAll().find((r) => r.leagueCode === cleanCode);
    if (regEntry?.noStandingsUntil && Date.parse(regEntry.noStandingsUntil) > Date.now()) {
      return null;
    }

    let resolvedName =
      (typeof targetInput === 'object' ? targetInput.leagueName : undefined) ||
      mappedUrlInfo?.name ||
      regEntry?.leagueName ||
      rawCode.replace(/_/g, ' ');
    let resolvedCountry =
      (typeof targetInput === 'object' ? targetInput.country : undefined) ||
      mappedUrlInfo?.country ||
      regEntry?.country ||
      'International';

    if (resolvedName.includes(':')) {
      const colonIdx = resolvedName.indexOf(':');
      const prefixCountry = resolvedName.slice(0, colonIdx).trim();
      const suffixLeague = resolvedName.slice(colonIdx + 1).trim();
      if (suffixLeague) {
        if (resolvedCountry === 'International' && prefixCountry) {
          resolvedCountry = prefixCountry;
        }
        resolvedName = suffixLeague;
      }
    }

    let baseLeagueUrl =
      this.normalizeLeagueBasePath(typeof targetInput === 'object' ? targetInput.leagueUrl : undefined) ||
      mappedUrlInfo?.path ||
      this.normalizeLeagueBasePath(regEntry?.flashscoreUrl);

    if (isSimulationLeague(cleanCode, resolvedName, resolvedCountry, baseLeagueUrl)) {
      return null;
    }

    if (!baseLeagueUrl) {
      baseLeagueUrl = (await this.discoverFlashscoreTournamentPath(resolvedCountry, resolvedName, cleanCode)) || undefined;
    }

    if (!baseLeagueUrl) {
      const countrySlug = this.slugifySegment(resolvedCountry);
      const parts = cleanCode.split('_');
      if (countrySlug && countrySlug !== 'international') {
        const prefixCheck = `${countrySlug.replace(/-/g, '_')}_`;
        const slugRemainder = cleanCode.startsWith(prefixCheck)
          ? cleanCode.slice(prefixCheck.length).replace(/_/g, '-')
          : this.slugifySegment(resolvedName);
        if (slugRemainder) {
          baseLeagueUrl = `/football/${countrySlug}/${slugRemainder}/`;
        }
      } else if (parts.length >= 2) {
        baseLeagueUrl = `/football/${parts[0]}/${parts.slice(1).join('-')}/`;
      }
    }

    let resolvedTid =
      (typeof targetInput === 'object' ? targetInput.tournamentId : undefined) ||
      regEntry?.flashscoreTournamentId;
    let resolvedSid =
      (typeof targetInput === 'object' ? targetInput.tournamentStageId : undefined) ||
      regEntry?.flashscoreStageId;
    let feedText: string | null = null;

    // 1. Direct fast path using ZE + ZC IDs from daily Flashscore feeds / league_registry
    if (resolvedTid && resolvedSid) {
      feedText = await this.fetchDirectStandingsFeed(resolvedTid, resolvedSid);
    }

    // 2. HTML header resolution path (leaguePageHeaderData -> to_<tid>_<sid>_1)
    if (!feedText && baseLeagueUrl) {
      const htmlInfo = await this.resolveStandingsIdsFromHtml(`${baseLeagueUrl}standings/`);
      if (htmlInfo) {
        if (htmlInfo.initialFeed) {
          feedText = htmlInfo.initialFeed;
        } else if (htmlInfo.tournamentId && htmlInfo.tournamentStageId) {
          resolvedTid = htmlInfo.tournamentId;
          resolvedSid = htmlInfo.tournamentStageId;
          feedText = await this.fetchDirectStandingsFeed(resolvedTid, resolvedSid);
        }
      }
    }

    if (!feedText) {
      db.upsertLeagueRegistryBatch([
        {
          leagueKey: cleanCode,
          leagueCode: cleanCode,
          leagueName: resolvedName,
          country: resolvedCountry,
          flashscoreUrl: baseLeagueUrl,
          flashscoreTournamentId: resolvedTid,
          flashscoreStageId: resolvedSid,
          noStandingsUntil: new Date(Date.now() + 24 * 3600_000).toISOString(),
        },
      ]);
      return null;
    }

    const parsed = parseFlashscoreStandingsFeed(feedText);
    if (!parsed.table || parsed.table.length === 0) {
      db.upsertLeagueRegistryBatch([
        {
          leagueKey: cleanCode,
          leagueCode: cleanCode,
          leagueName: resolvedName,
          country: resolvedCountry,
          flashscoreUrl: baseLeagueUrl,
          flashscoreTournamentId: resolvedTid,
          flashscoreStageId: resolvedSid,
          noStandingsUntil: new Date(Date.now() + 24 * 3600_000).toISOString(),
        },
      ]);
      return null;
    }

    const table: LeagueStandingTable = {
      leagueCode: cleanCode,
      leagueName: resolvedName,
      country: resolvedCountry,
      leagueUrl: baseLeagueUrl,
      season: getCurrentSeason(),
      tournamentId: resolvedTid,
      updatedAt: new Date().toISOString(),
      source: 'FLASHSCORE_SCRAPED',
      table: parsed.table,
      groups: parsed.groups,
    };

    db.saveLeagueStandings(table);
    db.upsertLeagueRegistryBatch([
      {
        leagueKey: cleanCode,
        leagueCode: cleanCode,
        leagueName: resolvedName,
        country: resolvedCountry,
        flashscoreUrl: baseLeagueUrl,
        flashscoreTournamentId: resolvedTid,
        flashscoreStageId: resolvedSid,
        standingsTeamsCount: parsed.table.length,
        lastStandingsSyncedAt: table.updatedAt,
      },
    ]);
    return table;
  }

  /**
   * Discovers and pre-scrapes standings for every league discovered in stored Flashscore feeds,
   * upcoming fixtures, and the global catalog during Full Sync.
   */
  async syncAllCatalogStandings(
    onProgress?: (processed: number, total: number, saved: number) => void,
    options?: { shouldStop?: () => boolean }
  ): Promise<{ totalAttempted: number; savedCount: number }> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) {
      return { totalAttempted: 0, savedCount: 0 };
    }
    type CatalogTarget = {
      leagueCode: string;
      leagueName: string;
      country: string;
      leagueUrl?: string;
      tournamentId?: string;
      tournamentStageId?: string;
    };

    const dedupMap = new Map<string, CatalogTarget>();
    const urlMap = this.getKnownStandingsUrlMap();
    const noStandingsSkipCodes = new Set(
      db
        .getLeagueRegistryAll()
        .filter((r) => r.noStandingsUntil && Date.parse(r.noStandingsUntil) > Date.now())
        .map((r) => r.leagueCode.toLowerCase())
    );

    await melbetOddsService.getActiveMelbetLeagues().catch(() => []);
    const melbetLoaded = melbetOddsService.hasActiveMelbetLeaguesLoaded();
    const byCodeKey = new Map<string, CatalogTarget>();

    const mergeTarget = (candidate: CatalogTarget, enrichOnly = false) => {
      const normUrl = this.normalizeLeagueBasePath(candidate.leagueUrl);
      const normCode = cleanStr(candidate.leagueCode || '').toLowerCase().trim();
      if (!normCode || noStandingsSkipCodes.has(normCode)) return;
      if (
        isSimulationLeague(normCode, candidate.leagueName, candidate.country, normUrl) ||
        isExcludedLeague(normCode, candidate.leagueName, candidate.country, normUrl)
      ) {
        return;
      }

      const matchedMelbet = enrichOnly && melbetLoaded
        ? findRegisteredMelbetLeague(normCode, candidate.country) ||
          findRegisteredMelbetLeague(candidate.leagueName, candidate.country)
        : undefined;
      const lookupCode = matchedMelbet ? cleanStr(matchedMelbet.code).toLowerCase() : normCode;

      const tidKey =
        candidate.tournamentId && candidate.tournamentStageId
          ? `tid:${candidate.tournamentId}_${candidate.tournamentStageId}`
          : undefined;
      const key = normUrl ? `url:${normUrl}` : tidKey || `code:${lookupCode}`;

      const existing = byCodeKey.get(lookupCode) || dedupMap.get(key);
      if (existing) {
        if (!existing.tournamentId && candidate.tournamentId) existing.tournamentId = candidate.tournamentId;
        if (!existing.tournamentStageId && candidate.tournamentStageId) existing.tournamentStageId = candidate.tournamentStageId;
        if (!existing.leagueUrl && normUrl) existing.leagueUrl = normUrl;
        if (candidate.leagueName && candidate.leagueName.length > 0 && existing.leagueName === existing.leagueCode) {
          existing.leagueName = candidate.leagueName;
        }
        return;
      }

      if (enrichOnly) return;
      if (melbetLoaded && !melbetOddsService.isLeagueOnMelbet(normCode, candidate.leagueName, candidate.country)) {
        return;
      }

      const entry: CatalogTarget = {
        ...candidate,
        leagueCode: normCode,
        leagueUrl: normUrl,
      };
      dedupMap.set(key, entry);
      byCodeKey.set(normCode, entry);
    };

    if (melbetLoaded) {
      // 1. Seed strictly from the canonical Melbet league list
      for (const ml of melbetOddsService.getCachedMelbetLeagues()) {
        const codeLower = cleanStr(ml.code).toLowerCase();
        mergeTarget({
          leagueCode: codeLower,
          leagueName: ml.name,
          country: ml.country || 'International',
          leagueUrl: urlMap[codeLower]?.path,
        });
      }
      // Enrich known Flashscore URL paths for Melbet leagues
      for (const m of this.getMarqueeLeagues()) {
        mergeTarget(
          {
            leagueCode: m.code,
            leagueName: m.name,
            country: m.country,
            leagueUrl: m.url,
          },
          true
        );
      }
    } else {
      // Cold-start fallback before Melbet leagues load
      for (const m of this.getMarqueeLeagues()) {
        mergeTarget({
          leagueCode: m.code,
          leagueName: m.name,
          country: m.country,
          leagueUrl: m.url,
        });
      }
      for (const g of GLOBAL_LEAGUES_DATASET) {
        const codeLower = g.code.toLowerCase();
        const mapped = urlMap[codeLower];
        mergeTarget({
          leagueCode: codeLower,
          leagueName: g.name,
          country: g.country || 'International',
          leagueUrl: mapped?.path,
        });
      }
    }

    // 2. Attach Flashscore ZE+ZC IDs & URLs discovered from raw feeds / league_registry
    const discovered = db.getDiscoveredTournamentsFromDb();
    for (const item of discovered) {
      const mapped = this.mapToLeagueCode(item.tournament, item.country);
      const rawCleanName = item.tournament.includes(':')
        ? item.tournament.slice(item.tournament.indexOf(':') + 1).trim()
        : item.tournament.trim();

      mergeTarget(
        {
          leagueCode: (item.leagueCode || mapped.code).toLowerCase(),
          leagueName: rawCleanName || mapped.name,
          country: item.country || 'International',
          leagueUrl: item.leagueUrl,
          tournamentId: item.tournamentId,
          tournamentStageId: item.tournamentStageId,
        },
        melbetLoaded
      );
    }

    const targets = Array.from(dedupMap.values());
    // Direct ZE+ZC feed targets execute in <200ms each; HTML-only fallback targets run afterwards
    const directTargets = targets.filter((t) => Boolean(t.tournamentId && t.tournamentStageId));
    const htmlTargets = targets.filter((t) => !(t.tournamentId && t.tournamentStageId));

    const totalAttempted = targets.length;
    let processed = 0;
    let savedCount = 0;

    const runBatches = async (list: CatalogTarget[], concurrency: number) => {
      for (let i = 0; i < list.length; i += concurrency) {
        if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) break;
        const batch = list.slice(i, i + concurrency);
        const results = await Promise.allSettled(
          batch.map((t) => this.fetchAndSaveLeagueStandings(t))
        );
        for (const r of results) {
          processed++;
          if (r.status === 'fulfilled' && r.value && r.value.table.length > 0) {
            savedCount++;
          }
        }
        onProgress?.(processed, totalAttempted, savedCount);
      }
    };

    await runBatches(directTargets, 8);
    await runBatches(htmlTargets, 5);

    loggerService.addLog({
      level: 'SUCCESS',
      category: 'SCRAPER',
      source: 'FlashscoreScraper',
      message: `Synchronized league standings tables for ${savedCount}/${totalAttempted} discovered & catalog competitions`,
      details: { savedCount, totalAttempted, directTargets: directTargets.length, htmlTargets: htmlTargets.length },
    });

    return { totalAttempted, savedCount };
  }

  /**
   * Retrieves league standings table strictly 100% from SQLite database saved data
   */
  async getLeagueStandings(
    leagueCode: string,
    slugOrContext?:
      | string
      | {
          leagueUrl?: string;
          leagueName?: string;
          homeTeam?: string;
          awayTeam?: string;
        }
  ): Promise<LeagueStandingTable> {
    const cleanCode = (leagueCode || '').toLowerCase().trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const ctx = typeof slugOrContext === 'object' && slugOrContext !== null ? slugOrContext : undefined;
    if (!isSqliteEnabled() || isSimulationLeague(cleanCode, ctx?.leagueName, undefined, ctx?.leagueUrl, undefined, ctx?.homeTeam, ctx?.awayTeam)) {
      return {
        leagueCode: cleanCode,
        leagueName: ctx?.leagueName || cleanCode.replace(/_/g, ' ').toUpperCase(),
        country: cleanCode.split('_')[0]?.toUpperCase() || 'LEAGUE',
        season: getCurrentSeason(),
        updatedAt: new Date().toISOString(),
        source: 'FLASHSCORE_SCRAPED',
        table: [],
        groups: [],
      };
    }
    const homeTarget = ctx?.homeTeam?.trim() || '';
    const awayTarget = ctx?.awayTeam?.trim() || '';

    const hasTeamInTable = (rows: any[], team: string): boolean => {
      if (!team || !Array.isArray(rows)) return false;
      return rows.some((r) => r?.teamName && teamMatchScore(team, r.teamName) > 0);
    };

    const formatFound = (raw: any): LeagueStandingTable => {
      const tableData = Array.isArray(raw.table)
        ? raw.table
        : Array.isArray(raw.standings)
        ? raw.standings
        : [];
      const groupsData =
        Array.isArray(raw.groups) && raw.groups.length > 0
          ? raw.groups
          : tableData.length > 0
          ? [{ name: 'Standings', table: tableData }]
          : [];
      return {
        leagueCode: raw.leagueCode || cleanCode,
        leagueName: raw.leagueName || cleanCode.replace(/_/g, ' ').toUpperCase(),
        country: raw.country || 'LEAGUE',
        leagueUrl: raw.leagueUrl,
        season: raw.season || getCurrentSeason(),
        updatedAt: raw.updatedAt || new Date().toISOString(),
        source: 'FLASHSCORE_SCRAPED',
        table: tableData,
        groups: groupsData,
      };
    };

    const dbStandings = db.getLeagueStandings(cleanCode, ctx?.leagueUrl, ctx?.leagueName);
    if (dbStandings && Array.isArray(dbStandings.table) && dbStandings.table.length > 0) {
      if (!homeTarget && !awayTarget) {
        return formatFound(dbStandings);
      }
      if (hasTeamInTable(dbStandings.table, homeTarget) || hasTeamInTable(dbStandings.table, awayTarget)) {
        return formatFound(dbStandings);
      }
    }

    // Secondary lookup across all persisted league standings using URL / name / team overlap
    if (ctx?.leagueUrl || ctx?.leagueName || homeTarget || awayTarget) {
      const allTables = db.getAllLeagueStandingsTables();
      const normCtxUrl = ctx?.leagueUrl ? ctx.leagueUrl.trim().replace(/\/+$/, '').toLowerCase() : '';
      const normCtxName = ctx?.leagueName ? ctx.leagueName.trim().toLowerCase() : '';

      if (normCtxUrl) {
        const byUrl = allTables.find(
          (t) => t.leagueUrl && t.leagueUrl.trim().replace(/\/+$/, '').toLowerCase() === normCtxUrl
        );
        if (byUrl) return formatFound(byUrl);
      }

      if (homeTarget && awayTarget) {
        // Prefer table matching leagueName/code where both teams appear
        const matchingBoth = allTables.filter(
          (t) => hasTeamInTable(t.table, homeTarget) && hasTeamInTable(t.table, awayTarget)
        );
        if (matchingBoth.length === 1) {
          return formatFound(matchingBoth[0]);
        }
        if (matchingBoth.length > 1) {
          const nameMatched = matchingBoth.find((t) => {
            const ln = (t.leagueName || '').toLowerCase();
            return (normCtxName && (ln.includes(normCtxName) || normCtxName.includes(ln))) || t.leagueCode.toLowerCase() === cleanCode;
          });
          return formatFound(nameMatched || matchingBoth[0]);
        }
      }
    }

    if (dbStandings && Array.isArray(dbStandings.table) && dbStandings.table.length > 0) {
      return formatFound(dbStandings);
    }

    return {
      leagueCode: cleanCode,
      leagueName: ctx?.leagueName || cleanCode.replace(/_/g, ' ').toUpperCase(),
      country: cleanCode.split('_')[0]?.toUpperCase() || 'LEAGUE',
      season: getCurrentSeason(),
      updatedAt: new Date().toISOString(),
      source: 'FLASHSCORE_SCRAPED',
      table: [],
      groups: [],
    };
  }
  public getProviderStatus(): ProviderStatus {
    return {
      id: 'FLASHSCORE',
      name: 'Flashscore Live Scraper',
      type: 'SCRAPER',
      status: isScrapingEnabled() ? 'ONLINE' : 'STANDBY',
      latencyMs: 0,
      description: 'Direct FlashscoreScraping engine extracting live match results, in-play statistics, worldwide fixtures, and results directly from Flashscore.',
      features: ['Direct Flashscore Feed Scraper', 'Real-Time In-Play Scores', '50+ Worldwide Leagues & Cups', 'Live Statistics & Results', 'Instant SQLite Sync'],
    };
  }
}

export const flashscoreScraperService = new FlashscoreScraperService();
