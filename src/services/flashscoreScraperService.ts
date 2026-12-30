import { cleanFixtureId, Fixture, HistoricalMatch, LeagueCode, HeadToHeadMeasurement, LeagueRegistryEntry, LeagueStandingTable, ProviderStatus } from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import { db } from '../core/db.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { cleanStr, findRegisteredMelbetLeague, isExcludedLeague, isHardExcludedMatch, isSimulationLeague, mapTournamentToLeagueCode } from '../core/leagueMapper.js';
import { getLeaguePopularityScore, sortFixturesForHydration } from '../core/leaguePriority.js';
import { isKnownVolatileLeague } from '../core/volatileLeagues.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import { melbetOddsService } from './melbetOddsService.js';

import {
  CircuitState,
  convertHistoricalMatchToFixture,
  extractShotsFromStatsArray,
  FLASHSCORE_FEED_BASE,
  FLASHSCORE_NINJA_BASE,
  FSIGN_HEADER,
  isPredominantlyCyrillicFeed,
  parseMatchStatisticsFeedText,
  ScraperCircuitBreaker,
  scraperCircuitBreaker,
  STATIC_IMAGE_BASE,
} from './flashscoreScraperHelpers.js';

export {
  convertHistoricalMatchToFixture,
  extractShotsFromStatsArray,
  parseMatchStatisticsFeedText,
  ScraperCircuitBreaker,
  scraperCircuitBreaker,
};
export type { CircuitState };



import { GLOBAL_LEAGUES_DATASET } from '../core/globalLeaguesDataset.js';
import {
  getCurrentSeason,
  getSeasonForDateStr,
  getUtcDateStr,
  normalizeDateStr,
  getStandardDateStr,
} from '../core/dateUtils.js';
import { formatErrorDetails, loggerService } from './loggerService.js';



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
} from '../core/feedParser.js';

// Rotation cursors for tail coverage (skipped-matches fix): persisted in the
// existing app_settings kv store (no new table). Each cursor records the last
// league attempted, so the next sync starts after it and leagues beyond an
// old top-N cut are reached within N syncs instead of being re-ranked out.
const BACKFILL_ROTATION_CURSOR_KEY = 'backfill_rotation_cursor_v1';
const STANDINGS_ROTATION_CURSOR_KEY = 'standings_rotation_cursor_v1';

function readRotationCursor(key: string): string | null {
  try {
    const raw = db.getAppSettingJson<{ lastLeagueCode?: string }>(key);
    const code = typeof raw?.lastLeagueCode === 'string' ? raw.lastLeagueCode.toLowerCase().trim() : '';
    return code || null;
  } catch {
    return null;
  }
}

function writeRotationCursor(key: string, leagueCode: string): void {
  try {
    db.setAppSettingJson(key, {
      lastLeagueCode: leagueCode.toLowerCase(),
      updatedAt: new Date().toISOString(),
    });
  } catch {}
}

// Round-robin rotation: start the list just after the cursor league (wrapping
// around), so a sync cut short by its safety watchdog still covers a
// different slice next time. Returns the list unchanged when there is no
// usable cursor.
function rotateListAfterCursor<T>(
  list: T[],
  codeOf: (item: T) => string,
  cursorCode: string | null
): T[] {
  if (!cursorCode || list.length <= 1) return list;
  const idx = list.findIndex((item) => codeOf(item) === cursorCode);
  if (idx < 0 || idx === list.length - 1) return list;
  return [...list.slice(idx + 1), ...list.slice(0, idx + 1)];
}

export class FlashscoreScraperService {
  // perf/free-tier: the old CACHE_TTL_MS / lastFetchTime fields were dead code
  // (never read anywhere). The effective Flashscore caches are the country-hub
  // links cache (5–30 min, see getCountryHubLinks) and the 8s live-scores cache
  // in fixturesWorkerService (deliberately short: live polls run every 10s),
  // so there is no safe Flashscore TTL left to lengthen.
  private inFlightH2HRequests = new Map<string, Promise<HeadToHeadMeasurement>>();
  private inFlightStandingsRequests = new Map<string, Promise<LeagueStandingTable | null>>();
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
      // Minimal-SQLite v5: no local raw-feed fallback anymore — the
      // verbatim feed text is not persisted. A failed fetch returns null
      // and the caller retries on the next sync.
      loggerService.addLog({
        level: loggerService.isSyncVerboseMode() ? 'WARN' : 'INFO',
        category: 'SCRAPER',
        source: 'FlashscoreScraperService',
        message: `Flashscore feed fallback for path "${path}": ${cbErr?.message || 'Remote endpoints unavailable'}`,
        details: formatErrorDetails(cbErr, {
          path,
          lastError: lastError?.message,
          lastErrorCause: lastError?.cause ? String(lastError.cause) : undefined,
          timestamp: new Date().toISOString(),
        }),
      });

      return null;
    }
  }

  // Minimal-SQLite v5: fetches a feed and parses/persists only the
  // structured matches. The verbatim feed text is NOT saved anymore
  // (raw_feed_data dropped); readers use the parsed tables or re-fetch.
  async fetchAndParseFeed(path: string): Promise<string | null> {
    if (!isScrapingEnabled()) return null;
    const rawText = await this.fetchFlashscoreFeed(path);
    if (rawText && isSqliteEnabled()) {
      // Automatically parse and persist match records from raw feed text into database tables
      try {
        const rawMatches = parseFeedText(rawText);
        if (rawMatches && rawMatches.length > 0) {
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
                season: getSeasonForDateStr(dateStr),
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



  /**
   * Scrapes multi-day upcoming Flashscore fixtures (days 0..7) and saves them into flashscore_scraped_matches
   * so that upcoming Melbet fixtures can always be aligned to Flashscore IDs for H2H and recent form hydration.
   * Returns the scraped fixtures as well as the count: the Full Data Sync
   * uses them as the upcoming universe for the Melbet availability gate
   * (Flashscore first, Melbet availability second).
   */
  async syncUpcomingFlashscoreMatches(options?: {
    shouldStop?: () => boolean;
  }): Promise<{ count: number; fixtures: Fixture[] }> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) return { count: 0, fixtures: [] };
    await melbetOddsService.getActiveMelbetLeagues().catch(() => []);
    const dayOffsets = [0, 1, 2, 3, 4, 5, 6, 7];
    const scrapedMatchesForDb: any[] = [];
    const scrapedFixtures: Fixture[] = [];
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
        const feedText = await this.fetchAndParseFeed(feedPath);
        if (!feedText) continue;

        const metas = extractTournamentMetadataFromFeed(feedText);
        for (const meta of metas) {
          const mapped = this.mapToLeagueCode(meta.tournament, meta.country);
          if (isExcludedLeague(mapped.code, mapped.name, meta.country, meta.leagueUrl, meta.tournament)) {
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
          if (isExcludedLeague(code, name, m.country, m.leagueUrl, m.tournament, m.homeTeam, m.awayTeam)) {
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
          scrapedFixtures.push({
            id: `fs_${m.matchId}`,
            providerId: 'FLASHSCORE',
            league: code as LeagueCode,
            leagueName: name,
            matchDate: dateStr,
            kickOffTime,
            timestamp: Math.floor(matchDateObj.getTime() / 1000),
            homeTeam: m.homeTeam,
            awayTeam: m.awayTeam,
            homeBadge: m.homeBadge ? `${STATIC_IMAGE_BASE}${m.homeBadge}` : undefined,
            awayBadge: m.awayBadge ? `${STATIC_IMAGE_BASE}${m.awayBadge}` : undefined,
            status: m.statusCode === '2' ? 'LIVE' : 'SCHEDULED',
            stage: m.tournament,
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
    return { count: scrapedMatchesForDb.length, fixtures: scrapedFixtures };
  }

  /**
   * Scrapes live in-play scores from Flashscore
   */
  async getLiveScores(): Promise<LiveScore[]> {
    if (!isScrapingEnabled()) {
      return [];
    }
    const feedPath = 'f_1_0_0_en_1';
    const feedText = await this.fetchAndParseFeed(feedPath);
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
    const rawText = await this.fetchAndParseFeed(feedPath);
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
    this.countryHubLinksCache.clear();
  }

  /**
   * Discovers and scrapes full multi-year season archive results for a given tournament path
   */
  async scrapeLeagueArchive(
    baseLeaguePath: string,
    leagueCode: string,
    maxSeasons = 2,
    _allowPlaywrightFallback = false
  ): Promise<HistoricalMatch[]> {
    if (!isScrapingEnabled() || isSimulationLeague(leagueCode, undefined, undefined, baseLeaguePath)) {
      return [];
    }
    const historicalMatches: HistoricalMatch[] = [];
    const seenMatchIds = new Set<string>();

    const fetchPageWithRetry = async (url: string, timeoutMs = 10_000): Promise<string | null> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          const controller = new AbortController();
          timer = setTimeout(() => controller.abort(), timeoutMs);
          const res = await fetch(url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'en-US,en;q=0.9',
            },
            signal: controller.signal,
          });
          if (res.ok) {
            return await res.text();
          }
          if (res.status >= 400 && res.status < 500 && res.status !== 429) {
            return null;
          }
        } catch (err) {
          if (attempt === 1) {
            loggerService.addLog({
              level: 'INFO',
              category: 'SCRAPER',
              source: 'FlashscoreScraperService',
              message: `Archive fetch note for ${leagueCode} (${url}): ${err}`,
            });
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      return null;
    };

    const normalizedBase = this.normalizeLeagueBasePath(baseLeaguePath);
    if (!normalizedBase) {
      return [];
    }

    try {
      // 1. Fetch the /archive/ page to discover past season URLs (handles both href attributes and JSON escaped-slash URLs)
      const cleanBase = normalizedBase.replace(/\/$/, '');
      const archiveUrl = `https://www.flashscore.com${cleanBase}/archive/`;
      const currentResultsUrl = `https://www.flashscore.com${cleanBase}/results/`;
      let seasonUrls: string[] = [currentResultsUrl];

      const archiveHtml = await fetchPageWithRetry(archiveUrl, 10_000);
      if (archiveHtml) {
        const extractedPaths = new Set<string>();
        // Legacy href="/football/country/league-2025-2026/results/"
        for (const m of archiveHtml.matchAll(/href=["'](\/football\/[a-z0-9-]+\/[a-z0-9-]+-[0-9]{4}(?:-[0-9]{4})?(?:\/results)?\/)["']/gi)) {
          const p = m[1].replace(/\/results\/?$/i, '/');
          extractedPaths.add(`https://www.flashscore.com${p}results/`);
        }
        // Current Flashscore JSON payload: "url":"\/football\/country\/league-2025-2026\/"
        for (const m of archiveHtml.matchAll(/["']url["']\s*:\s*["'](\\\/football\\\/[a-z0-9-]+\\\/[a-z0-9-]+-[0-9]{4}(?:-[0-9]{4})?\\\/)["']/gi)) {
          const unescaped = m[1].replace(/\\\//g, '/').replace(/\/results\/?$/i, '/');
          extractedPaths.add(`https://www.flashscore.com${unescaped}results/`);
        }
        // Plain JSON without escaping: "url":"/football/country/league-2025-2026/"
        for (const m of archiveHtml.matchAll(/["']url["']\s*:\s*["'](\/football\/[a-z0-9-]+\/[a-z0-9-]+-[0-9]{4}(?:-[0-9]{4})?\/)["']/gi)) {
          const p = m[1].replace(/\/results\/?$/i, '/');
          extractedPaths.add(`https://www.flashscore.com${p}results/`);
        }
        if (extractedPaths.size > 0) {
          const ordered = Array.from(extractedPaths).filter((u) => u !== currentResultsUrl);
          seasonUrls = [currentResultsUrl, ...ordered].slice(0, maxSeasons);
        }
      }

      // 2. Scrape results for each discovered season (prefer full `results` feed over truncated `summary-results`)
      for (const seasonUrl of seasonUrls) {
        if (!isScrapingEnabled()) break;
        const html = await fetchPageWithRetry(seasonUrl, 10_000);
        if (!html) continue;

        const fullResultsMatch = html.match(/cjs\.initialFeeds\[['"]results['"]\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);
        const summaryResultsMatch = html.match(/cjs\.initialFeeds\[['"]summary-results['"]\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);
        const feedCandidates = [fullResultsMatch?.[1], summaryResultsMatch?.[1]].filter(
          (s): s is string => Boolean(s && s.length > 0)
        );
        if (feedCandidates.length === 0) continue;

        const seasonSlugMatch = seasonUrl.match(/-(\d{4})-(\d{4})\//);
        const singleYearMatch = !seasonSlugMatch ? seasonUrl.match(/-(\d{4})\//) : null;
        const urlSeason = seasonSlugMatch
          ? `${seasonSlugMatch[1]}/${seasonSlugMatch[2]}`
          : singleYearMatch
          ? `${singleYearMatch[1]}/${singleYearMatch[1]}`
          : null;

        for (const rawFeedData of feedCandidates) {
          const sections = rawFeedData.split('~');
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
    // Always keep marquee anchor leagues so top-tier football archives are never dropped by alias mismatches
    return all;
  }

  private static readonly FLASHSCORE_COUNTRY_ALIASES: Record<string, string> = {
    'united-states': 'usa',
    'us': 'usa',
    'uae': 'united-arab-emirates',
    'cote-d-ivoire': 'ivory-coast',
    'bosnia-herzegovina': 'bosnia-and-herzegovina',
    'czechia': 'czech-republic',
    'korea-republic': 'south-korea',
    'turkiye': 'turkey',
    'east-timor': 'timor-leste',
    'n-ireland': 'northern-ireland',
    'rep-of-ireland': 'ireland',
    'republic-of-ireland': 'ireland',
    'china-pr': 'china',
    'congo-dr': 'dr-congo',
    'f-y-r-macedonia': 'north-macedonia',
    'cabo-verde': 'cape-verde',
    'swaziland': 'eswatini',
    'burma': 'myanmar',
    'ksa': 'saudi-arabia',
    'saudi': 'saudi-arabia',
    'uk': 'england',
  };

  private resolveFlashscoreCountrySlug(rawCountry?: string, leagueCode?: string): string {
    const cleanCode = String(leagueCode || '').toLowerCase().trim();
    const rawSlug = this.slugifySegment(rawCountry);

    if (rawSlug && rawSlug !== 'international' && rawSlug !== 'worldwide') {
      return FlashscoreScraperService.FLASHSCORE_COUNTRY_ALIASES[rawSlug] || rawSlug;
    }

    // Derive multi-word country prefix from normalized Melbet/Flashscore league codes
    const knownCodePrefixes: Array<[string, string]> = [
      ['united_arab_emirates_', 'united-arab-emirates'],
      ['bosnia_and_herzegovina_', 'bosnia-and-herzegovina'],
      ['bosnia_herzegovina_', 'bosnia-and-herzegovina'],
      ['trinidad_and_tobago_', 'trinidad-and-tobago'],
      ['northern_ireland_', 'northern-ireland'],
      ['republic_of_ireland_', 'ireland'],
      ['saudi_arabia_', 'saudi-arabia'],
      ['south_africa_', 'south-africa'],
      ['south_korea_', 'south-korea'],
      ['south_america_', 'south-america'],
      ['north_macedonia_', 'north-macedonia'],
      ['costa_rica_', 'costa-rica'],
      ['ivory_coast_', 'ivory-coast'],
      ['cote_d_ivoire_', 'ivory-coast'],
      ['czech_republic_', 'czech-republic'],
      ['east_timor_', 'timor-leste'],
      ['timor_leste_', 'timor-leste'],
      ['hong_kong_', 'hong-kong'],
      ['cape_verde_', 'cape-verde'],
      ['dr_congo_', 'dr-congo'],
      ['congo_dr_', 'dr-congo'],
      ['united_states_', 'usa'],
      ['usa_', 'usa'],
      ['uae_', 'united-arab-emirates'],
    ];
    for (const [prefix, slug] of knownCodePrefixes) {
      if (cleanCode.startsWith(prefix)) return slug;
    }

    const firstToken = cleanCode.split('_')[0];
    if (
      firstToken &&
      firstToken.length >= 3 &&
      !['e0', 'e1', 'sp1', 'd1', 'd2', 'i1', 'f1', 'n1', 'nl1', 'p1', 'po1', 'ucl', 'uel', 'uecl'].includes(firstToken)
    ) {
      return FlashscoreScraperService.FLASHSCORE_COUNTRY_ALIASES[firstToken] || firstToken;
    }
    return 'europe';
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
    let resolvedCountry = String(country || '').trim();
    let tournament = rawName;

    if (tournament.includes(':')) {
      const idx = tournament.indexOf(':');
      const prefix = tournament.slice(0, idx).trim();
      const suffix = tournament.slice(idx + 1).trim();
      if (!resolvedCountry || resolvedCountry.toLowerCase() === 'international') {
        resolvedCountry = prefix || 'International';
      }
      tournament = suffix || tournament;
    }

    // Handle Melbet dot-separated names like "UAE. Division 3" or "Saudi Arabia. Division 1"
    const dotMatch = tournament.match(/^([A-Za-z][A-Za-z\s.'-]{1,34})\.\s+(.+)$/);
    if (dotMatch) {
      const dotPrefix = dotMatch[1].trim();
      const dotSuffix = dotMatch[2].trim();
      const dotPrefixSlug = this.slugifySegment(dotPrefix);
      const resolvedCountrySlug = this.slugifySegment(resolvedCountry);
      const canonicalDotSlug = FlashscoreScraperService.FLASHSCORE_COUNTRY_ALIASES[dotPrefixSlug] || dotPrefixSlug;
      const canonicalCountrySlug = FlashscoreScraperService.FLASHSCORE_COUNTRY_ALIASES[resolvedCountrySlug] || resolvedCountrySlug;
      const isCountryPrefix =
        (!resolvedCountry || resolvedCountry.toLowerCase() === 'international') ||
        canonicalDotSlug === canonicalCountrySlug ||
        dotPrefixSlug === 'uae' && canonicalCountrySlug === 'united-arab-emirates' ||
        dotPrefixSlug === 'ksa' && canonicalCountrySlug === 'saudi-arabia' ||
        dotPrefixSlug === 'usa' && canonicalCountrySlug === 'usa';

      if (dotSuffix && isCountryPrefix && !/^\d+$/.test(dotPrefix)) {
        if (!resolvedCountry || resolvedCountry.toLowerCase() === 'international') {
          resolvedCountry = dotPrefix;
        }
        tournament = dotSuffix;
      }
    }

    return {
      country: resolvedCountry || 'International',
      tournament,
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
          : db.getUpcomingFixtures({ skipSort: true, skipPredictionBlobs: true });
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

      if (melbetLoaded && melbetOddsService.getCachedMelbetLeagues().length >= 20 && merged.size >= 20) {
        db.purgeNonMelbetLeagues(
          (code, leagueName, country, stage) =>
            melbetOddsService.isLeagueOnMelbet(code, leagueName, country, stage),
          new Set(merged.keys())
        );
      }
    } catch (err: any) {
      console.warn('[FlashscoreScraper] seedAndSyncLeagueRegistry notice:', err?.message);
      if (loggerService.isSyncVerboseMode()) {
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'FlashscoreRegistry',
          message: `League registry seed error: ${err?.message || err}`,
          details: formatErrorDetails(err),
        });
      }
    }
  }

  /**
   * Fetches a Flashscore country football hub page (`/football/{countrySlug}/`) once per country
   * and matches a tournament path (`/football/{country}/{slug}/`) for the given competition.
   */
  public async discoverFlashscoreTournamentPath(
    country?: string,
    leagueName?: string,
    leagueCode?: string,
    options?: {
      signal?: AbortSignal;
      regEntry?: LeagueRegistryEntry | null;
      urlMap?: Record<string, { path: string; name: string; country: string }>;
    }
  ): Promise<string | null> {
    if (!isScrapingEnabled() || options?.signal?.aborted) return null;

    const cleanCode = String(leagueCode || '').toLowerCase().trim();
    const urlMap = options?.urlMap || this.getKnownStandingsUrlMap();
    if (cleanCode && urlMap[cleanCode]?.path) {
      return urlMap[cleanCode].path;
    }

    if (isSqliteEnabled() && cleanCode) {
      const regHit = options?.regEntry !== undefined ? options.regEntry : db.getLeagueRegistryByCode(cleanCode);
      if (regHit?.flashscoreUrl) {
        return this.normalizeLeagueBasePath(regHit.flashscoreUrl) || null;
      }
    }

    const parsed = this.parseCountryAndTournament(leagueName, country);
    const rawCountrySlug = this.slugifySegment(parsed.country);
    const primaryCountrySlug = this.resolveFlashscoreCountrySlug(parsed.country, cleanCode);
    const candidateCountrySlugs: string[] = [primaryCountrySlug];
    if (rawCountrySlug && rawCountrySlug !== primaryCountrySlug && rawCountrySlug !== 'international' && rawCountrySlug !== 'worldwide') {
      candidateCountrySlugs.push(rawCountrySlug);
    }

    let countrySlug = primaryCountrySlug;
    let links: Array<{ path: string; slug: string; text: string }> = [];

    for (const attemptSlug of candidateCountrySlugs) {
      countrySlug = attemptSlug;
      const cacheEntry = this.countryHubLinksCache.get(attemptSlug);
      const cacheTtlMs = cacheEntry && cacheEntry.links.length > 0 ? 30 * 60_000 : 5 * 60_000;
      if (cacheEntry && Date.now() - cacheEntry.fetchedAt < cacheTtlMs) {
        links = cacheEntry.links;
        if (links.length > 0) break;
        continue;
      }

      if (options?.signal?.aborted) return null;
      const scoped = this.createLinkedAbortController(4_500, options?.signal);
      let shouldNegativeCache = false;
      let attemptLinks: Array<{ path: string; slug: string; text: string }> = [];
      let got404 = false;
      try {
        const res = await fetch(`https://www.flashscore.com/football/${attemptSlug}/`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: scoped.controller.signal,
        });
        if (res.ok) {
          const html = await this.readResponseTextWithLimit(res, 1_200_000);
          const escapedCountry = attemptSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
            attemptLinks.push({ path: p, slug, text });
          }
          // Fallback bare href scan without anchor text
          if (attemptLinks.length === 0) {
            const bareRegex = new RegExp(`(\\/football\\/${escapedCountry}\\/([a-z0-9-]+)\\/)`, 'gi');
            while ((m = bareRegex.exec(html)) !== null) {
              const p = m[1];
              const slug = m[2];
              if (!p || !slug || seenPaths.has(p)) continue;
              seenPaths.add(p);
              attemptLinks.push({ path: p, slug, text: slug.replace(/-/g, ' ') });
            }
          }
          shouldNegativeCache = attemptLinks.length === 0;
        } else if (!options?.signal?.aborted) {
          shouldNegativeCache = true;
          got404 = res.status === 404;
          const hasFallbackSlug = attemptSlug !== candidateCountrySlugs[candidateCountrySlugs.length - 1];
          if ((!got404 || !hasFallbackSlug) && loggerService.isSyncVerboseMode()) {
            loggerService.addLog({
              level: res.status === 403 || res.status === 429 ? 'ERROR' : 'WARN',
              category: 'SCRAPER',
              source: 'FlashscoreDiscovery',
              message: `Country hub HTTP ${res.status} for /football/${attemptSlug}/ (${cleanCode || leagueName || 'unknown'})`,
              details: { countrySlug: attemptSlug, leagueCode: cleanCode, leagueName, httpStatus: res.status },
            });
          }
        }
      } catch (err: any) {
        if (!options?.signal?.aborted) {
          shouldNegativeCache = true;
          if (loggerService.isSyncVerboseMode()) {
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'FlashscoreDiscovery',
              message: `Country hub fetch failed for /football/${attemptSlug}/: ${err?.message || err}`,
              details: formatErrorDetails(err, { countrySlug: attemptSlug, leagueCode: cleanCode, leagueName }),
            });
          }
        }
      } finally {
        scoped.cleanup();
      }

      if (attemptLinks.length > 0 || shouldNegativeCache) {
        const maxCountryHubEntries = runtimeConstraints.isLowMemoryMode ? 20 : 60;
        if (this.countryHubLinksCache.has(attemptSlug)) {
          this.countryHubLinksCache.delete(attemptSlug);
        } else if (this.countryHubLinksCache.size >= maxCountryHubEntries) {
          const oldest = this.countryHubLinksCache.keys().next().value;
          if (oldest !== undefined) this.countryHubLinksCache.delete(oldest);
        }
        this.countryHubLinksCache.set(attemptSlug, { fetchedAt: Date.now(), links: attemptLinks });
      }

      if (attemptLinks.length > 0) {
        links = attemptLinks;
        break;
      }
      if (!got404) break;
    }

    if (links.length === 0) return null;

    const WORD_NUMBER_MAP: Record<string, string> = {
      first: '1',
      one: '1',
      second: '2',
      two: '2',
      third: '3',
      three: '3',
      fourth: '4',
      four: '4',
      fifth: '5',
      five: '5',
    };
    const GENERIC_TOKENS = new Set([
      'league',
      'liga',
      'ligue',
      'championship',
      'division',
      'cup',
      'football',
      'soccer',
      'pro',
      'professional',
      'the',
      'of',
      'and',
    ]);
    const countryTokenSet = new Set(
      [...countrySlug.split('-'), ...rawCountrySlug.split('-'), 'uae', 'usa', 'ksa'].filter(Boolean)
    );
    const tokenizeComp = (raw: string): { all: string[]; numbers: Set<string>; meaningful: Set<string> } => {
      const normalized = this.slugifySegment(raw)
        .split('-')
        .filter(Boolean)
        .map((t) => WORD_NUMBER_MAP[t] || t);
      const all = normalized.filter((t) => t.length >= 2 || /^\d+$/.test(t));
      const numbers = new Set(normalized.filter((t) => /^\d+$/.test(t)));
      const meaningful = new Set(
        all.filter((t) => !GENERIC_TOKENS.has(t) && !countryTokenSet.has(t))
      );
      return { all, numbers, meaningful };
    };

    const targetName = (parsed.tournament || cleanCode.replace(/_/g, ' ')).trim();
    const targetSlug = this.slugifySegment(targetName);
    const targetParsed = tokenizeComp(targetName);
    const targetIsWomen = /\b(?:women|fem|frauen|vrouwen|damer|w)\b/i.test(targetName);
    const targetIsYouth = /\b(?:u\d{2}|youth|reserves|junior)\b/i.test(targetName);
    const targetIsSuperCup = /\bsuper\b/i.test(targetName) && /\bcup\b/i.test(targetName);
    const targetIsCup = /\bcup\b/i.test(targetName);
    const targetIsNational = /\bnational\b/i.test(targetName);

    let bestPath: string | null = null;
    let bestScore = 0;

    for (const cand of links) {
      const candStr = `${cand.slug} ${cand.text}`.toLowerCase();
      if (!targetIsWomen && /\b(?:women|feminin|frauen|vrouwen)\b/i.test(candStr)) continue;
      if (!targetIsYouth && /\b(?:u1\d|u2\d|youth|reserves)\b/i.test(candStr)) continue;

      const candIsSuperCup = /\bsuper\b/i.test(candStr) && /\bcup\b/i.test(candStr);
      const candIsCup = /\bcup\b/i.test(candStr);
      if (targetIsSuperCup !== candIsSuperCup && (targetIsCup || candIsCup)) continue;
      if (targetIsCup && !candIsCup) continue;
      if (!targetIsNational && /\bnational\b/i.test(candStr) && /\bleague\b/i.test(candStr)) continue;

      const candParsed = tokenizeComp(cand.slug);

      // Hard-reject conflicting tier/division numbers (e.g. Division 3 vs Division 1, 2. Bundesliga vs Bundesliga)
      if (targetParsed.numbers.size > 0 || candParsed.numbers.size > 0) {
        let sameNumbers = targetParsed.numbers.size === candParsed.numbers.size;
        if (sameNumbers) {
          for (const n of targetParsed.numbers) {
            if (!candParsed.numbers.has(n)) {
              sameNumbers = false;
              break;
            }
          }
        }
        if (!sameNumbers) continue;
      }

      const targetNormSlug = targetParsed.all.join('-');
      const candNormSlug = candParsed.all.join('-');
      const candTextNormSlug = tokenizeComp(cand.text).all.join('-');

      let score = 0;
      if (cand.slug === targetSlug || (targetNormSlug && candNormSlug === targetNormSlug)) {
        score = 1000;
      } else if (
        this.slugifySegment(cand.text) === targetSlug ||
        (targetNormSlug && candTextNormSlug === targetNormSlug)
      ) {
        score = 950;
      } else {
        const targetSet = new Set(targetParsed.all);
        const candSet = new Set(candParsed.all);
        let overlap = 0;
        let meaningfulOverlap = 0;
        for (const t of targetSet) {
          if (candSet.has(t)) {
            overlap++;
            if (targetParsed.meaningful.has(t)) meaningfulOverlap++;
          }
        }
        // Reject matches based solely on generic words like "league" or "division"
        if (
          targetParsed.meaningful.size > 0 &&
          meaningfulOverlap === 0 &&
          targetParsed.numbers.size === 0
        ) {
          continue;
        }
        if (overlap > 0 && targetSet.size > 0) {
          const ratio = overlap / Math.max(targetSet.size, candSet.size);
          score = ratio * 750 + meaningfulOverlap * 120;
        }
        if (
          targetNormSlug.length >= 6 &&
          candNormSlug.length >= 6 &&
          (candNormSlug.includes(targetNormSlug) || targetNormSlug.includes(candNormSlug))
        ) {
          score = Math.max(score, 580);
        }
      }

      if (score > bestScore && score >= 550) {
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
      timeout = setTimeout(() => controller.abort(), 9000);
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
      const fullFixturesMatch = html.match(/cjs\.initialFeeds\[['"]fixtures['"]\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);
      const summaryFixturesMatch = html.match(/cjs\.initialFeeds\[['"]summary-fixtures['"]\]\s*=\s*\{\s*data:\s*[`"']([\s\S]*?)[`"']\s*\}/);
      const feedMatch = fullFixturesMatch?.[1] ? fullFixturesMatch : summaryFixturesMatch;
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

    await melbetOddsService.getActiveMelbetLeagues().catch(() => []);
    for (const offset of historyDayOffsets) {
      if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) break;
      const feedPath = `f_1_${offset}_3_en_1`;
      const feedText = await this.fetchAndParseFeed(feedPath);
      if (!feedText) continue;

      const metas = extractTournamentMetadataFromFeed(feedText);
      for (const meta of metas) {
        const mapped = this.mapToLeagueCode(meta.tournament, meta.country);
        if (isExcludedLeague(mapped.code, mapped.name, meta.country, meta.leagueUrl, meta.tournament)) {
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
          season: getSeasonForDateStr(dateStr),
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

    // Expanded multi-year completed season results for marquee leagues (mapped to canonical codes) + top active under-covered leagues
    const archiveTargets: Array<{ path: string; code: string; name: string; country: string; seasons: number }> =
      this.getMarqueeLeagues().map((m) => {
        const mapped = this.mapToLeagueCode(m.name, m.country);
        return {
          path: `${m.url}results/`,
          code: mapped.code && mapped.code !== 'all' ? mapped.code : m.code,
          name: mapped.name || m.name,
          country: m.country,
          seasons: 3,
        };
      });
    const seenArchiveCodes = new Set(archiveTargets.map((t) => t.code.toLowerCase()));

    // Dynamically add up to 60 active upcoming leagues that currently have <60 historical matches
    try {
      const histCountMap = db.getLeagueRegistryMatchCountMap();
      const registryByCode = new Map(db.getLeagueRegistryAll().map((r) => [r.leagueCode.toLowerCase(), r]));
      const activeUpcoming = db.getUpcomingFixtures({ skipSort: true, skipPredictionBlobs: true });
      const activeLeagues = new Map<string, { code: string; name: string; count: number; pop: number; hist: number }>();

      for (const f of activeUpcoming) {
        if (!f.league) continue;
        const c = f.league.toLowerCase().trim();
        if (
          seenArchiveCodes.has(c) ||
          isHardExcludedMatch(c, f.leagueName, undefined, f.leagueUrl)
        ) {
          continue;
        }
        const curHist = histCountMap.get(c) || 0;
        if (curHist >= 60) continue;
        const prev = activeLeagues.get(c);
        if (prev) {
          prev.count++;
        } else {
          activeLeagues.set(c, {
            code: c,
            name: f.leagueName || c,
            count: 1,
            pop: getLeaguePopularityScore(f.league, f.leagueName, f.stage),
            hist: curHist,
          });
        }
      }

      // Deficit-driven, uncapped (was top 60 by upcoming count): every
      // active league with < 60 historical matches gets an archive target,
      // thinnest first.
      const topUnderCovered = Array.from(activeLeagues.values()).sort(
        (a, b) => a.hist - b.hist || b.count - a.count || b.pop - a.pop
      );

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

    const existingRegByCode = new Map(db.getLeagueRegistryAll().map((r) => [r.leagueCode.toLowerCase(), r]));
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

    const archiveBatchSize = runtimeConstraints.isLowMemoryMode
      ? Math.max(1, runtimeConstraints.scraperMaxConcurrency)
      : 6;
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
          const prevCount = existingRegByCode.get(t.code.toLowerCase())?.archiveMatchesCount || 0;
          archiveRegistryUpdates.push({
            leagueKey: t.code.toLowerCase(),
            leagueCode: t.code.toLowerCase(),
            leagueName: t.name,
            country: t.country,
            flashscoreUrl: this.normalizeLeagueBasePath(t.path),
            lastArchiveSyncedAt: archiveNowIso,
            archiveMatchesCount: archivedMatches.length > 0 ? Math.max(prevCount, archivedMatches.length) : prevCount,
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

    // Upcoming fixture fetching is strictly handled by Melbet inside the manual Full Sync process.
    // Scrape and save standings for discovered & catalog leagues unless deferred to dedicated Full Sync step
    if (!options?.skipStandings && isScrapingEnabled() && isSqliteEnabled()) {
      await this.syncAllCatalogStandings();
    }

    return {
      success: true,
      matchesCount: Math.max(inserted, historicalMatches.length),
      message: `FlashscoreScraping synchronized ${historicalMatches.length} historical results across ${archiveTargets.length} competitions into database.`,
    };
  }

  /**
   * Targeted archive backfill executed AFTER upcoming fixtures are scraped (fixes the reset-sync ordering gap
   * where Step 3 runs against an empty upcoming_fixtures table).
   */
  public async syncHistoricalArchivesForUpcomingLeagues(
    upcoming: Fixture[],
    options?: {
      minHistoricalThreshold?: number;
      maxSeasons?: number;
      deadlineMs?: number;
      shouldStop?: () => boolean;
    }
  ): Promise<{ leaguesAttempted: number; matchesInserted: number }> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || !upcoming || upcoming.length === 0 || options?.shouldStop?.()) {
      return { leaguesAttempted: 0, matchesInserted: 0 };
    }

    const minHistoricalThreshold = options?.minHistoricalThreshold ?? 50;
    const maxSeasons = options?.maxSeasons ?? 2;
    // Safety watchdog only (was a 70s/85s hard cap that truncated the tail):
    // abort gracefully, never a coverage cap. The 90-min job watchdog in
    // syncJobService is the outer bound.
    const deadlineAt = Date.now() + (options?.deadlineMs ?? 20 * 60 * 1000);

    const histCountMap = db.getLeagueRegistryMatchCountMap();
    const registryByCode = new Map(db.getLeagueRegistryAll().map((r) => [r.leagueCode.toLowerCase(), r]));
    const activeLeagues = new Map<string, { code: string; name: string; count: number; pop: number; hist: number; url?: string }>();

    for (const f of upcoming) {
      if (!f?.league || f.status === 'FINISHED' || f.status === 'CANCELLED') continue;
      const c = f.league.toLowerCase().trim();
      if (!c || c === 'all' || isHardExcludedMatch(c, f.leagueName, undefined, f.leagueUrl, f.stage)) {
        continue;
      }
      const curHist = histCountMap.get(c) || 0;
      if (curHist >= minHistoricalThreshold) continue;
      const prev = activeLeagues.get(c);
      if (prev) {
        prev.count++;
        if (!prev.url && f.leagueUrl) prev.url = f.leagueUrl;
      } else {
        activeLeagues.set(c, {
          code: c,
          name: f.leagueName || c,
          count: 1,
          pop: getLeaguePopularityScore(f.league, f.leagueName, f.stage),
          hist: curHist,
          url: f.leagueUrl,
        });
      }
    }

    // Deficit-driven, not upcoming-count-driven: the thinnest archives go
    // first (deficit = threshold - archived matches), then the most upcoming
    // fixtures, then popularity. No maxLeagues slice any more (was top
    // 32/42). A persisted rotation cursor round-robins the start point, so
    // leagues past the old cut are reached on subsequent syncs when the
    // watchdog binds. Note: below70Count from the completeness report is not
    // used here — it needs a full fleet evaluation (universe rebuild) that
    // would cost a second universe build mid-sync; archive deficit is the
    // cheap proxy for the same thin leagues.
    const ranked = Array.from(activeLeagues.values()).sort(
      (a, b) =>
        minHistoricalThreshold - a.hist - (minHistoricalThreshold - b.hist) ||
        b.count - a.count ||
        b.pop - a.pop
    );
    const candidates = rotateListAfterCursor(
      ranked,
      (l) => l.code,
      readRotationCursor(BACKFILL_ROTATION_CURSOR_KEY)
    );

    if (candidates.length === 0) {
      return { leaguesAttempted: 0, matchesInserted: 0 };
    }

    const targets: Array<{ path: string; code: string; name: string; country: string; prevCount: number }> = [];
    for (const item of candidates) {
      if (options?.shouldStop?.() || Date.now() >= deadlineAt) break;
      const reg = registryByCode.get(item.code);
      let baseUrl = this.normalizeLeagueBasePath(item.url || reg?.flashscoreUrl);
      if (!baseUrl) {
        const parsedComp = this.parseCountryAndTournament(item.name, reg?.country);
        baseUrl =
          (await this.discoverFlashscoreTournamentPath(parsedComp.country, parsedComp.tournament, item.code)) ||
          undefined;
      }
      if (baseUrl) {
        targets.push({
          path: `${baseUrl}results/`,
          code: item.code,
          name: reg?.leagueName || item.name,
          country: reg?.country || 'International',
          prevCount: reg?.archiveMatchesCount || 0,
        });
      }
    }

    const collected: HistoricalMatch[] = [];
    const seenIds = new Set<string>();
    const regUpdates: Array<{
      leagueKey: string;
      leagueCode: string;
      leagueName: string;
      country?: string;
      flashscoreUrl?: string;
      lastArchiveSyncedAt: string;
      archiveMatchesCount: number;
    }> = [];
    const nowIso = new Date().toISOString();
    const batchSize = runtimeConstraints.isLowMemoryMode
      ? Math.max(1, runtimeConstraints.scraperMaxConcurrency)
      : 6;
    let leaguesAttempted = 0;
    const attemptedCodes: string[] = [];

    for (let i = 0; i < targets.length; i += batchSize) {
      if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.() || Date.now() >= deadlineAt) {
        break;
      }
      const batch = targets.slice(i, i + batchSize);
      leaguesAttempted += batch.length;
      await Promise.allSettled(
        batch.map(async (t) => {
          if (!isScrapingEnabled() || !isSqliteEnabled() || options?.shouldStop?.()) return;
          attemptedCodes.push(t.code);
          try {
            const archived = await this.scrapeLeagueArchive(t.path, t.code, maxSeasons, false);
            for (const am of archived) {
              if (!seenIds.has(am.id)) {
                seenIds.add(am.id);
                collected.push(am);
              }
            }
            if (archived.length > 0) {
              regUpdates.push({
                leagueKey: t.code.toLowerCase(),
                leagueCode: t.code.toLowerCase(),
                leagueName: t.name,
                country: t.country,
                flashscoreUrl: this.normalizeLeagueBasePath(t.path),
                lastArchiveSyncedAt: nowIso,
                archiveMatchesCount: Math.max(t.prevCount, archived.length),
              });
            }
          } catch (archErr: any) {
            if (loggerService.isSyncVerboseMode()) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'FlashscoreArchive',
                message: `Archive backfill error for ${t.code} (${t.path}): ${archErr?.message || archErr}`,
                details: formatErrorDetails(archErr, { leagueCode: t.code, path: t.path, maxSeasons }),
              });
            }
          }
        })
      );
    }

    if (regUpdates.length > 0) {
      db.upsertLeagueRegistryBatch(regUpdates);
    }
    // Advance the rotation cursor to the last league actually attempted, so
    // the next sync starts after it.
    if (attemptedCodes.length > 0) {
      writeRotationCursor(BACKFILL_ROTATION_CURSOR_KEY, attemptedCodes[attemptedCodes.length - 1]);
    }
    let inserted = 0;
    if (collected.length > 0) {
      inserted = db.insertHistoricalMatches(collected);
      loggerService.addLog({
        level: 'SUCCESS',
        category: 'SCRAPER',
        source: 'FlashscoreScraperService',
        message: `Backfilled ${collected.length} historical matches across ${regUpdates.length}/${leaguesAttempted} under-covered upcoming leagues`,
      });
    }
    return { leaguesAttempted, matchesInserted: Math.max(inserted, collected.length) };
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
    // Minimal-SQLite v5: no stored raw H2H feeds anymore — the cached
    // measurement below is the fast path, and a miss goes straight to
    // the live df_hh_1_* fetch in the try block.
    const existing = isSqliteEnabled()
      ? db.getPredictionMeasurement(matchId, fixtureHomeTeam, fixtureAwayTeam)
      : null;

    if (
      existing &&
      (existing.parserVersion || 0) >= H2H_PARSER_VERSION &&
      (hasTenRecentEach(existing) || !isScrapingEnabled())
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
      let feedText: string | null = null;

      if (fsMatchId && !feedText && isScrapingEnabled()) {
        try {
          const fetched = await this.fetchFlashscoreFeed(`df_hh_1_${fsMatchId}`);
          if (fetched && (fetched.includes('KB÷') || fetched.includes('KC÷'))) {
            feedText = fetched;
            loggerService.addLog({
              level: 'INFO',
              category: 'SCRAPER',
              source: 'FlashscoreScraper',
              message: `Fetched fresh H2H feed from Flashscore network for resolved match ID ${fsMatchId} (original: ${cleanId})`,
            });
          }
        } catch (h2hNetErr: any) {
          if (loggerService.isSyncVerboseMode()) {
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'FlashscoreH2H',
              message: `H2H network error for df_hh_1_${fsMatchId} (${fixtureHomeTeam || '?'} vs ${fixtureAwayTeam || '?'}): ${h2hNetErr?.message || h2hNetErr}`,
              details: formatErrorDetails(h2hNetErr, { cleanId, fsMatchId }),
            });
          }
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
    } catch (h2hErr: any) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `H2H feed unavailable for match ${cleanId} (${fixtureHomeTeam || 'Home'} vs ${fixtureAwayTeam || 'Away'}): ${h2hErr?.message || 'using baseline head-to-head'}`,
        details: formatErrorDetails(h2hErr, { cleanId, fsMatchId, fixtureHomeTeam, fixtureAwayTeam }),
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
    // limit <= 0 means all candidates (was 140): H2H is prefetched for every
    // upcoming fixture, bounded only by the caller's safety watchdog.
    limit = 0,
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

    const existingMelbetIds = db.getMelbetOddsFixtureIds(upcoming.map((f) => f.id));
    const hasMelbetOddsFn = (f: Fixture) => {
      const cid = cleanFixtureId(f.id);
      return Boolean(existingMelbetIds.has(cid) || existingMelbetIds.has(f.id) || f.marketOdds?.provider === 'MELBET');
    };

    const sortedUpcoming = sortFixturesForHydration(
      upcoming.filter(
        (f) =>
          f?.id &&
          f.status !== 'FINISHED' &&
          f.status !== 'CANCELLED' &&
          f.status !== 'POSTPONED' &&
          !isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam) &&
          !isHardExcludedMatch(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)
      ),
      hasMelbetOddsFn
    );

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
      let remoteFailures = 0;
      for (let i = 0; i < cappedRemote.length; i += batchSize) {
        if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) break;
        const slice = cappedRemote.slice(i, i + batchSize);
        const settled = await Promise.allSettled(
          slice.map(async ({ fixture }) => {
            if (!isScrapingEnabled() || !isSqliteEnabled() || shouldStop?.()) return false;
            const res = await this.getMatchHeadToHead(
              fixture.id,
              fixture.homeTeam,
              fixture.awayTeam,
              { div: fixture.league, leagueName: fixture.leagueName, stage: fixture.stage }
            );
            return isPopulatedH2HMeasurement(res);
          })
        );
        for (let sIdx = 0; sIdx < settled.length; sIdx++) {
          const r = settled[sIdx];
          if (r.status === 'fulfilled' && r.value) {
            count++;
          } else if (r.status === 'rejected') {
            remoteFailures++;
            if (loggerService.isSyncVerboseMode() && (remoteFailures <= 10 || remoteFailures % 10 === 0)) {
              const f = slice[sIdx]?.fixture;
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'FlashscoreH2H',
                message: `H2H batch item rejected for ${f?.homeTeam || '?'} vs ${f?.awayTeam || '?'}: ${(r.reason as any)?.message || r.reason}`,
                details: formatErrorDetails(r.reason, { fixtureId: f?.id }),
              });
            }
          }
        }
      }
    }

    // Build local historical + team-cache H2H for ALL fixtures without a Flashscore ID (pure SQLite, zero network)
    if (allowLocalFallback && localOnlyCandidates.length > 0 && !shouldStop?.()) {
      const localSlice = localOnlyCandidates;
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
   * Queries Flashscore full-match statistics feed (df_st_1_<cleanId>) with short timeout,
   * ninja-first mirror ordering, byte-capped streaming read, and structured outcome status
   * so missing/blocked feeds never stall bulk pipelines.
   */
  private async fetchMatchStatisticsFeedWithStatus(
    matchId: string,
    externalSignal?: AbortSignal,
    deadlineMs?: number
  ): Promise<{
    data: {
      statistics: Array<{ category: string; homeValue: string; awayValue: string }>;
      hs?: number;
      asShots?: number;
      hst?: number;
      ast?: number;
    } | null;
    status: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted';
    httpStatus?: number;
    failedUrl?: string;
    errorMessage?: string;
  }> {
    if (!isScrapingEnabled()) return { data: null, status: 'empty' };
    if (externalSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
      return { data: null, status: 'aborted' };
    }
    const cleanId = cleanFixtureId(matchId);
    if (!cleanId) return { data: null, status: 'empty' };

    const urls = [
      `${FLASHSCORE_NINJA_BASE}/df_st_1_${cleanId}`,
      `${FLASHSCORE_FEED_BASE}/df_st_1_${cleanId}`,
    ];

    let hadNetworkFailure = false;
    let lastHttpStatus: number | undefined;
    let lastFailedUrl: string | undefined;
    let lastErrorMessage: string | undefined;

    for (const url of urls) {
      if (externalSignal?.aborted) return { data: null, status: 'aborted' };
      const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : 3_000;
      if (remainingMs <= 150) return { data: null, status: 'aborted' };

      const perAttemptMs = Math.max(500, Math.min(3_000, remainingMs));
      const scoped = this.createLinkedAbortController(perAttemptMs, externalSignal);
      try {
        const res = await fetch(url, {
          headers: {
            'x-fsign': FSIGN_HEADER,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Referer': 'https://www.flashscore.com/',
            'Origin': 'https://www.flashscore.com',
            'X-Requested-With': 'XMLHttpRequest',
            'Accept': '*/*',
          },
          signal: scoped.controller.signal,
        });
        lastHttpStatus = res.status;
        lastFailedUrl = url;
        if (res.status === 404) {
          return { data: null, status: 'not_found', httpStatus: 404, failedUrl: url };
        }
        if (res.status === 403 || res.status === 429) {
          return {
            data: null,
            status: 'blocked',
            httpStatus: res.status,
            failedUrl: url,
            errorMessage: `HTTP ${res.status} on ${url}`,
          };
        }
        if (!res.ok) {
          hadNetworkFailure = true;
          lastErrorMessage = `HTTP ${res.status} on ${url}`;
          continue;
        }
        const text = await this.readResponseTextWithLimit(res, 400_000);
        if (!text || (!text.includes('SG÷') && !text.includes('SH÷'))) {
          return { data: null, status: 'empty', httpStatus: res.status, failedUrl: url };
        }
        const parsed = parseMatchStatisticsFeedText(text);
        if (parsed.statistics.length > 0) {
          return { data: parsed, status: 'ok', httpStatus: res.status };
        }
        return { data: null, status: 'empty', httpStatus: res.status, failedUrl: url };
      } catch (err: any) {
        if (externalSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
          return { data: null, status: 'aborted', failedUrl: url, errorMessage: err?.message };
        }
        hadNetworkFailure = true;
        lastFailedUrl = url;
        lastErrorMessage = err?.name === 'AbortError'
          ? `Timeout after ${perAttemptMs}ms on ${url}`
          : err?.message || String(err);
      } finally {
        scoped.cleanup();
      }
    }

    return {
      data: null,
      status: hadNetworkFailure ? 'network_error' : 'empty',
      httpStatus: lastHttpStatus,
      failedUrl: lastFailedUrl,
      errorMessage: lastErrorMessage,
    };
  }

  /**
   * Queries Flashscore full-match statistics feed (df_st_1_<cleanId>) with short timeout
   * bypassing the global circuit breaker so individual missing feeds never stall bulk pipelines.
   */
  public async fetchMatchStatisticsFeed(
    matchId: string,
    externalSignal?: AbortSignal
  ): Promise<{
    statistics: Array<{ category: string; homeValue: string; awayValue: string }>;
    hs?: number;
    asShots?: number;
    hst?: number;
    ast?: number;
  } | null> {
    const res = await this.fetchMatchStatisticsFeedWithStatus(matchId, externalSignal);
    return res.data;
  }

  /**
   * Enriches recent finished matches (last 90d) of teams with upcoming fixtures using df_st_1_ shot telemetry
   * so ApexEngine's shot-quality xG model activates on live scraped matches.
   * Uses a bounded worker pool with per-item hard timeout, live per-feed progress,
   * blocked/network circuit breaker, and incremental SQLite flushes.
   */
  public async enrichHistoricalShotStatsForUpcomingTeams(
    upcoming: Fixture[],
    // limit <= 0 means the 1000-target safety bound (was 70 teams).
    limit = 0,
    concurrency = 6,
    shouldStopOrOpts?:
      | (() => boolean)
      | {
          shouldStop?: () => boolean;
          fixtureWindowLimit?: number;
          signal?: AbortSignal;
          deadlineMs?: number;
          onProgress?: (processed: number, total: number, enriched: number) => void;
          onComplete?: (meta: {
            enriched: number;
            processed: number;
            total: number;
            aborted: boolean;
            circuitBroken: boolean;
          }) => void;
        }
  ): Promise<number> {
    const shouldStop = typeof shouldStopOrOpts === 'function' ? shouldStopOrOpts : shouldStopOrOpts?.shouldStop;
    const signal = typeof shouldStopOrOpts === 'object' ? shouldStopOrOpts?.signal : undefined;
    const deadlineMs = typeof shouldStopOrOpts === 'object' ? shouldStopOrOpts?.deadlineMs : undefined;
    const onProgress = typeof shouldStopOrOpts === 'object' ? shouldStopOrOpts?.onProgress : undefined;
    const onComplete = typeof shouldStopOrOpts === 'object' ? shouldStopOrOpts?.onComplete : undefined;
    // fixtureWindowLimit <= 0 means all sorted fixtures (was 120).
    const fixtureWindowLimit =
      typeof shouldStopOrOpts === 'object' && shouldStopOrOpts?.fixtureWindowLimit !== undefined
        ? shouldStopOrOpts.fixtureWindowLimit
        : 0;
    const isStopped = () =>
      Boolean(
        !isScrapingEnabled() ||
          !isSqliteEnabled() ||
          signal?.aborted ||
          (deadlineMs !== undefined && Date.now() >= deadlineMs) ||
          shouldStop?.()
      );
    if (!upcoming || upcoming.length === 0 || isStopped()) return 0;

    // Lightweight membership check avoids loading and JSON-parsing entire odds tables at Stage 3
    const existingMelbetIds = db.getMelbetOddsFixtureIds(upcoming.map((f) => f.id));
    const hasMelbetOddsFn = (f: Fixture) => {
      const cid = cleanFixtureId(f.id);
      return Boolean(existingMelbetIds.has(cid) || existingMelbetIds.has(f.id) || f.marketOdds?.provider === 'MELBET');
    };

    const sortedUpcoming = sortFixturesForHydration(
      upcoming.filter(
        (f) =>
          f.status !== 'FINISHED' &&
          f.status !== 'CANCELLED' &&
          f.status !== 'POSTPONED' &&
          !isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam) &&
          !isExcludedLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam) &&
          !isKnownVolatileLeague(f.league) &&
          !isKnownVolatileLeague(f.leagueName)
      ),
      hasMelbetOddsFn
    );

    const prioritizedUpcoming = fixtureWindowLimit > 0 ? sortedUpcoming.slice(0, fixtureWindowLimit) : sortedUpcoming;

    const teamNames = Array.from(
      new Set(prioritizedUpcoming.flatMap((f) => [f.homeTeam, f.awayTeam]).filter(Boolean))
    );
    if (teamNames.length === 0 || isStopped()) return 0;

    const effectiveLimit = limit > 0 ? limit : 1000;
    const missingTargets = db.getRecentFinishedMatchesMissingShotsForTeams(teamNames, effectiveLimit);
    if (missingTargets.length === 0 || isStopped()) return 0;

    type ShotUpdateItem = {
      matchId: string;
      hs?: number;
      asShots?: number;
      hst?: number;
      ast?: number;
      statistics?: Array<{ category: string; homeValue?: string; awayValue?: string }>;
    };

    const pendingUpdates: ShotUpdateItem[] = [];
    const workerCount = runtimeConstraints.isLowMemoryMode
      ? Math.max(1, Math.min(3, concurrency))
      : Math.max(1, Math.min(6, concurrency));

    let nextIdx = 0;
    let processed = 0;
    let enrichedTotal = 0;
    let consecutiveNetworkFailures = 0;
    let consecutiveBlocked = 0;
    let totalNetworkFailures = 0;
    let totalEmptyFeeds = 0;
    let breakerTripped = false;
    const maxConsecutiveNetworkFailures = runtimeConstraints.isLowMemoryMode ? 5 : 8;
    const maxConsecutiveBlocked = 3;
    const flushBatchSize = 12;

    const flushPending = (skipCheckpoint: boolean) => {
      if (pendingUpdates.length === 0 || !isSqliteEnabled()) return;
      const chunk = pendingUpdates.splice(0, pendingUpdates.length);
      db.updateHistoricalAndScrapedShotStatsBatch(chunk, { skipCheckpoint });
    };

    const fetchItemWithHardCap = async (matchId: string) => {
      const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : 4_500;
      if (remainingMs <= 150) {
        return { data: null, status: 'aborted' as const };
      }
      const capMs = Math.max(600, Math.min(4_500, remainingMs));
      let capTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          this.fetchMatchStatisticsFeedWithStatus(matchId, signal, deadlineMs),
          new Promise<{
            data: null;
            status: 'network_error';
            httpStatus?: number;
            failedUrl?: string;
            errorMessage: string;
          }>((resolve) => {
            capTimer = setTimeout(
              () =>
                resolve({
                  data: null,
                  status: 'network_error',
                  errorMessage: `Hard item timeout after ${capMs}ms for df_st_1_${cleanFixtureId(matchId)}`,
                }),
              capMs
            );
            if (typeof (capTimer as any)?.unref === 'function') (capTimer as any).unref();
          }),
        ]);
      } finally {
        if (capTimer) clearTimeout(capTimer);
      }
    };

    const runWorker = async () => {
      while (!isStopped() && !breakerTripped) {
        const myIdx = nextIdx++;
        if (myIdx >= missingTargets.length) break;
        const item = missingTargets[myIdx];
        const itemStartedAt = Date.now();

        let outcome: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted' = 'network_error';
        let errDetail: { httpStatus?: number; failedUrl?: string; errorMessage?: string } = {};
        try {
          const res = await fetchItemWithHardCap(item.matchId);
          outcome = res.status;
          errDetail = {
            httpStatus: res.httpStatus,
            failedUrl: res.failedUrl,
            errorMessage: res.errorMessage,
          };
          const parsed = res.data;
          if (
            parsed &&
            (parsed.hs !== undefined || parsed.hst !== undefined || parsed.statistics.length > 0)
          ) {
            pendingUpdates.push({
              matchId: item.matchId,
              hs: parsed.hs,
              asShots: parsed.asShots,
              hst: parsed.hst,
              ast: parsed.ast,
              statistics: parsed.statistics,
            });
            enrichedTotal++;
            if (pendingUpdates.length >= flushBatchSize) {
              flushPending(true);
            }
          }
        } catch (err: any) {
          outcome = isStopped() ? 'aborted' : 'network_error';
          errDetail.errorMessage = err?.message || String(err);
        }

        if (outcome === 'blocked') {
          consecutiveBlocked++;
          consecutiveNetworkFailures++;
          totalNetworkFailures++;
        } else if (outcome === 'network_error') {
          consecutiveNetworkFailures++;
          totalNetworkFailures++;
        } else if (outcome === 'empty' || outcome === 'not_found') {
          totalEmptyFeeds++;
          consecutiveNetworkFailures = 0;
          consecutiveBlocked = 0;
        } else if (outcome !== 'aborted') {
          consecutiveNetworkFailures = 0;
          consecutiveBlocked = 0;
        }

        if (
          loggerService.isSyncVerboseMode() &&
          (outcome === 'blocked' ||
            (outcome === 'network_error' && (totalNetworkFailures <= 15 || totalNetworkFailures % 10 === 0)))
        ) {
          loggerService.addLog({
            level: outcome === 'blocked' ? 'ERROR' : 'WARN',
            category: 'SCRAPER',
            source: 'ShotTelemetry',
            message: `Shot feed ${outcome} for ${item.matchId} (${item.homeTeam} vs ${item.awayTeam}): ${errDetail.errorMessage || outcome}`,
            details: {
              matchId: item.matchId,
              matchDate: item.matchDate,
              outcome,
              httpStatus: errDetail.httpStatus,
              url: errDetail.failedUrl,
              elapsedMs: Date.now() - itemStartedAt,
              consecutiveBlocked,
              consecutiveNetworkFailures,
            },
          });
        }

        if (
          consecutiveBlocked >= maxConsecutiveBlocked ||
          consecutiveNetworkFailures >= maxConsecutiveNetworkFailures
        ) {
          breakerTripped = true;
        }

        processed++;
        if (onProgress) {
          try {
            onProgress(processed, missingTargets.length, enrichedTotal);
          } catch {}
        }
        if (processed % 3 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(workerCount, missingTargets.length) },
      () => runWorker()
    );
    await Promise.allSettled(workers);

    // Flush any remaining enriched rows and perform a single PASSIVE checkpoint
    flushPending(false);

    const aborted = isStopped();
    if (breakerTripped) {
      loggerService.addLog({
        level: 'ERROR',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Shot telemetry circuit breaker tripped (${enrichedTotal}/${processed} enriched, ${consecutiveBlocked} blocked, ${consecutiveNetworkFailures} consecutive failures)`,
        details: {
          enrichedTotal,
          processed,
          totalTargets: missingTargets.length,
          totalNetworkFailures,
          totalEmptyFeeds,
          consecutiveBlocked,
          consecutiveNetworkFailures,
        },
      });
    } else if (enrichedTotal > 0 || aborted || totalNetworkFailures > 0) {
      loggerService.addLog({
        level: aborted || totalNetworkFailures > 0 ? 'WARN' : 'INFO',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Enriched shot telemetry (df_st_1_) for ${enrichedTotal}/${missingTargets.length} recent finished matches${aborted ? ' (cap reached)' : ''}`,
        details: {
          enrichedTotal,
          processed,
          totalTargets: missingTargets.length,
          totalNetworkFailures,
          totalEmptyFeeds,
          aborted,
        },
      });
    }

    onComplete?.({
      enriched: enrichedTotal,
      processed,
      total: missingTargets.length,
      aborted,
      circuitBroken: breakerTripped,
    });

    return enrichedTotal;
  }

  private normalizeLeagueBasePath(rawPath?: string): string | undefined {
    if (!rawPath) return undefined;
    let clean = String(rawPath).trim();
    if (!clean) return undefined;
    clean = clean.replace(/^https?:\/\/(?:www\.)?flashscore\.[a-z.]+/i, '');
    if (!clean.startsWith('/')) clean = `/${clean}`;
    clean = clean.replace(/\/{2,}/g, '/');
    clean = clean.replace(/\/+(?:standings|results|fixtures|archive)\/?$/i, '/');
    if (!clean.endsWith('/')) clean = `${clean}/`;
    const match = clean.toLowerCase().match(/^\/football\/([a-z0-9-]+)((?:\/[a-z0-9-]+){1,3}\/)$/);
    if (!match) {
      return undefined;
    }
    const normalizedCountry = FlashscoreScraperService.FLASHSCORE_COUNTRY_ALIASES[match[1]] || match[1];
    return `/football/${normalizedCountry}${match[2]}`;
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
      'belgium_jupiler_league': { path: '/football/belgium/jupiler-pro-league/', name: 'Jupiler Pro League', country: 'Belgium' },
      'scotland_premiership': { path: '/football/scotland/premiership/', name: 'Premiership', country: 'Scotland' },
      'austria_bundesliga': { path: '/football/austria/bundesliga/', name: 'Bundesliga', country: 'Austria' },
      'switzerland_super_league': { path: '/football/switzerland/super-league/', name: 'Super League', country: 'Switzerland' },
      'denmark_superliga': { path: '/football/denmark/superliga/', name: 'Superliga', country: 'Denmark' },
      'norway_eliteserien': { path: '/football/norway/eliteserien/', name: 'Eliteserien', country: 'Norway' },
      'sweden_allsvenskan': { path: '/football/sweden/allsvenskan/', name: 'Allsvenskan', country: 'Sweden' },
      'greece_super_league': { path: '/football/greece/super-league/', name: 'Super League', country: 'Greece' },
      'greece_superleague_2': { path: '/football/greece/super-league-2/', name: 'Super League 2', country: 'Greece' },
      'poland_ekstraklasa': { path: '/football/poland/ekstraklasa/', name: 'Ekstraklasa', country: 'Poland' },
      'mexico_liga_mx': { path: '/football/mexico/liga-mx/', name: 'Liga MX', country: 'Mexico' },
      'argentina_liga_profesional': { path: '/football/argentina/torneo-betano/', name: 'Torneo Betano', country: 'Argentina' },
      'japan_j1_league': { path: '/football/japan/j1-league/', name: 'J1 League', country: 'Japan' },
      'south_korea_k_league_1': { path: '/football/south-korea/k-league-1/', name: 'K League 1', country: 'South Korea' },
      'england_football_league_trophy': { path: '/football/england/efl-trophy/', name: 'EFL Trophy', country: 'England' },
      'england_league_cup': { path: '/football/england/efl-cup/', name: 'EFL Cup', country: 'England' },
      'albania_division_1': { path: '/football/albania/kategoria-e-pare/', name: 'First Division', country: 'Albania' },
      'international_oman_professional_league': { path: '/football/oman/professional-league/', name: 'Professional League', country: 'Oman' },
      'nigeria_premier_league': { path: '/football/nigeria/npfl/', name: 'NPFL', country: 'Nigeria' },
      'south_africa_premier_soccer_league': { path: '/football/south-africa/betway-premiership/', name: 'Betway Premiership', country: 'South Africa' },
      'united_arab_emirates_uae_pro_league': { path: '/football/united-arab-emirates/uae-league/', name: 'UAE Pro League', country: 'United Arab Emirates' },
      'united_arab_emirates_division_1': { path: '/football/united-arab-emirates/division-1/', name: 'Division 1', country: 'United Arab Emirates' },
      'saudi_arabia_saudi_professional_league': { path: '/football/saudi-arabia/saudi-professional-league/', name: 'Saudi Professional League', country: 'Saudi Arabia' },
      'saudi_arabia_division_1': { path: '/football/saudi-arabia/division-1/', name: 'Division 1', country: 'Saudi Arabia' },
      'saudi_arabia_division_2': { path: '/football/saudi-arabia/division-2/', name: 'Division 2', country: 'Saudi Arabia' },
      'israel_premier_league': { path: '/football/israel/ligat-ha-al/', name: 'Ligat ha\'Al', country: 'Israel' },
      'turkey_turkish_super_cup': { path: '/football/turkey/super-cup/', name: 'Super Cup', country: 'Turkey' },
      'russia_russian_championship_league_1': { path: '/football/russia/fnl/', name: 'FNL', country: 'Russia' },
      'india_super_league': { path: '/football/india/isl/', name: 'ISL', country: 'India' },
    };
  }

  private createLinkedAbortController(timeoutMs: number, externalSignal?: AbortSignal): {
    controller: AbortController;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(externalSignal?.reason || new Error('External abort'));
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    if (typeof (timer as any)?.unref === 'function') {
      (timer as any).unref();
    }
    return {
      controller,
      cleanup: () => {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      },
    };
  }

  private async readResponseTextWithLimit(res: Response, maxBytes: number): Promise<string> {
    if (!res.body || typeof (res.body as any).getReader !== 'function') {
      const full = await res.text();
      return full.length > maxBytes ? full.slice(0, maxBytes) : full;
    }
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    let out = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength > remaining) {
          out += decoder.decode(value.subarray(0, remaining), { stream: false });
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        out += decoder.decode(value, { stream: true });
        total += value.byteLength;
      }
      out += decoder.decode();
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
    return out;
  }

  /**
   * Queries Flashscore's official standings feed (`to_<tournamentId>_<tournamentStageId>_1`) directly.
   * Bypasses the global circuit breaker so individual empty/404 cup stages never stall batch sync,
   * while still surfacing blocked/network_error outcomes so batch callers can trip early.
   */
  private async fetchDirectStandingsFeed(
    tournamentId: string,
    tournamentStageId: string,
    externalSignal?: AbortSignal
  ): Promise<{
    text: string | null;
    status: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted';
    httpStatus?: number;
    failedUrl?: string;
    errorMessage?: string;
  }> {
    if (!isScrapingEnabled() || !tournamentId || !tournamentStageId) {
      return { text: null, status: 'empty' };
    }
    if (externalSignal?.aborted) {
      return { text: null, status: 'aborted' };
    }

    const path = `to_${tournamentId.trim()}_${tournamentStageId.trim()}_1`;
    const urls = [
      `${FLASHSCORE_NINJA_BASE}/${path}`,
      `https://global.flashscore.ninja/2/x/feed/${path}`,
      `${FLASHSCORE_FEED_BASE}/${path}`,
    ];

    let hadNetworkFailure = false;
    let lastHttpStatus: number | undefined;
    let lastFailedUrl: string | undefined;
    let lastErrorMessage: string | undefined;

    for (const url of urls) {
      if (externalSignal?.aborted) {
        return { text: null, status: 'aborted' };
      }
      const scoped = this.createLinkedAbortController(3_500, externalSignal);
      try {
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
          signal: scoped.controller.signal,
        });

        lastHttpStatus = res.status;
        lastFailedUrl = url;
        if (res.status === 404) {
          return { text: null, status: 'not_found', httpStatus: 404, failedUrl: url };
        }
        if (res.status === 403 || res.status === 429) {
          return {
            text: null,
            status: 'blocked',
            httpStatus: res.status,
            failedUrl: url,
            errorMessage: `HTTP ${res.status} on ${url}`,
          };
        }
        if (!res.ok) {
          hadNetworkFailure = true;
          lastErrorMessage = `HTTP ${res.status} on ${url}`;
          continue;
        }

        const text = await this.readResponseTextWithLimit(res, 600_000);
        if (!text || isPredominantlyCyrillicFeed(text)) {
          lastErrorMessage = !text
            ? lastErrorMessage || `Empty body on ${url}`
            : `Cyrillic feed rejected on ${url}`;
          continue;
        }
        if (text.includes('TR÷') || text.includes('¬TR÷')) {
          return { text, status: 'ok', httpStatus: res.status };
        }
        // Valid 200 with no TR÷ means knockout cup / no standings table available on this stage
        return { text: null, status: 'empty', httpStatus: res.status, failedUrl: url };
      } catch (err: any) {
        if (externalSignal?.aborted) {
          return { text: null, status: 'aborted', failedUrl: url, errorMessage: err?.message };
        }
        hadNetworkFailure = true;
        lastFailedUrl = url;
        lastErrorMessage = err?.name === 'AbortError' ? `Timeout after 3500ms on ${url}` : err?.message || String(err);
      } finally {
        scoped.cleanup();
      }
    }

    return {
      text: null,
      status: hadNetworkFailure ? 'network_error' : 'empty',
      httpStatus: lastHttpStatus,
      failedUrl: lastFailedUrl,
      errorMessage: lastErrorMessage,
    };
  }

  /**
   * Fetches Flashscore standings HTML page to extract window.leaguePageHeaderData IDs (or inline initialFeeds)
   * when tournamentId/tournamentStageId were not already present in daily feeds.
   */
  private async resolveStandingsIdsFromHtml(
    standingsPath: string,
    externalSignal?: AbortSignal
  ): Promise<{
    data: {
      tournamentId?: string;
      tournamentStageId?: string;
      initialFeed?: string;
    } | null;
    status: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted';
    httpStatus?: number;
    failedUrl?: string;
    errorMessage?: string;
  }> {
    if (!isScrapingEnabled()) return { data: null, status: 'empty' };
    if (externalSignal?.aborted) return { data: null, status: 'aborted' };
    const scoped = this.createLinkedAbortController(4_500, externalSignal);
    const cleanPath = standingsPath.endsWith('/standings/')
      ? standingsPath
      : `${standingsPath.replace(/\/$/, '')}/standings/`;
    const pageUrl = `https://www.flashscore.com${cleanPath}`;
    try {
      const res = await fetch(pageUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: scoped.controller.signal,
      });

      if (res.status === 404) {
        return { data: null, status: 'not_found', httpStatus: 404, failedUrl: pageUrl };
      }
      if (res.status === 403 || res.status === 429) {
        return {
          data: null,
          status: 'blocked',
          httpStatus: res.status,
          failedUrl: pageUrl,
          errorMessage: `HTTP ${res.status} on ${pageUrl}`,
        };
      }
      if (!res.ok) {
        return {
          data: null,
          status: 'network_error',
          httpStatus: res.status,
          failedUrl: pageUrl,
          errorMessage: `HTTP ${res.status} on ${pageUrl}`,
        };
      }

      const html = await this.readResponseTextWithLimit(res, 900_000);

      // Extract inline initialFeeds['standings'] using linear indexOf slicing (no backtracking regex)
      let initialFeed: string | undefined;
      const marker = "cjs.initialFeeds['standings']";
      const markerIdx = html.indexOf(marker);
      if (markerIdx >= 0) {
        const dataIdx = html.indexOf('data:', markerIdx);
        if (dataIdx >= 0 && dataIdx - markerIdx < 200) {
          let quoteIdx = dataIdx + 5;
          while (quoteIdx < html.length && html.charCodeAt(quoteIdx) <= 32) quoteIdx++;
          const quote = html[quoteIdx];
          if (quote === '`' || quote === "'" || quote === '"') {
            const endIdx = html.indexOf(quote, quoteIdx + 1);
            if (endIdx > quoteIdx + 1) {
              const candidate = html.slice(quoteIdx + 1, endIdx);
              if (candidate && !isPredominantlyCyrillicFeed(candidate)) {
                initialFeed = candidate;
              }
            }
          }
        }
      }

      const tidMatch = html.match(/(?:["']?tournamentId["']?)\s*:\s*["']([A-Za-z0-9]+)["']/);
      const sidMatch = html.match(/(?:["']?tournamentStageId["']?)\s*:\s*["']([A-Za-z0-9]+)["']/);

      if (!initialFeed && (!tidMatch?.[1] || !sidMatch?.[1])) {
        return { data: null, status: 'empty', httpStatus: res.status, failedUrl: pageUrl };
      }

      return {
        data: {
          tournamentId: tidMatch?.[1],
          tournamentStageId: sidMatch?.[1],
          initialFeed,
        },
        status: 'ok',
        httpStatus: res.status,
      };
    } catch (err: any) {
      if (externalSignal?.aborted) {
        return { data: null, status: 'aborted', failedUrl: pageUrl, errorMessage: err?.message };
      }
      return {
        data: null,
        status: 'network_error',
        failedUrl: pageUrl,
        errorMessage: err?.name === 'AbortError' ? `Timeout after 4500ms on ${pageUrl}` : err?.message || String(err),
      };
    } finally {
      scoped.cleanup();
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
        },
    options?: {
      signal?: AbortSignal;
      regEntry?: LeagueRegistryEntry | null;
      urlMap?: Record<string, { path: string; name: string; country: string }>;
      skipFreshMs?: number;
      allowHtmlDiscovery?: boolean;
      onNetworkOutcome?: (
        outcome: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted',
        meta?: { leagueCode: string; url?: string; httpStatus?: number; errorMessage?: string }
      ) => void;
    }
  ): Promise<LeagueStandingTable | null> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || options?.signal?.aborted) return null;
    const rawCode = typeof targetInput === 'string' ? targetInput : targetInput.leagueCode;
    const cleanCode = String(rawCode || '')
      .toLowerCase()
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    if (!cleanCode) return null;

    const urlMap = options?.urlMap || this.getKnownStandingsUrlMap();
    const mappedUrlInfo = urlMap[cleanCode];

    const regEntry =
      options?.regEntry !== undefined ? options.regEntry : db.getLeagueRegistryByCode(cleanCode);
    if (regEntry?.noStandingsUntil && Date.parse(regEntry.noStandingsUntil) > Date.now()) {
      return null;
    }
    if (
      options?.skipFreshMs &&
      options.skipFreshMs > 0 &&
      regEntry?.lastStandingsSyncedAt &&
      (regEntry.standingsTeamsCount || 0) > 0 &&
      Date.now() - Date.parse(regEntry.lastStandingsSyncedAt) < options.skipFreshMs
    ) {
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

    if (!baseLeagueUrl && options?.allowHtmlDiscovery !== false && !options?.signal?.aborted) {
      baseLeagueUrl =
        (await this.discoverFlashscoreTournamentPath(resolvedCountry, resolvedName, cleanCode, {
          signal: options?.signal,
          regEntry,
          urlMap,
        })) || undefined;
    }

    let isGuessedFallbackUrl = false;
    if (!baseLeagueUrl) {
      const countrySlug = this.resolveFlashscoreCountrySlug(resolvedCountry, cleanCode);
      const parts = cleanCode.split('_');
      if (countrySlug && countrySlug !== 'europe') {
        const prefixCheck = `${countrySlug.replace(/-/g, '_')}_`;
        const slugRemainder = cleanCode.startsWith(prefixCheck)
          ? cleanCode.slice(prefixCheck.length).replace(/_/g, '-')
          : this.slugifySegment(resolvedName);
        if (slugRemainder) {
          baseLeagueUrl = `/football/${countrySlug}/${slugRemainder}/`;
          isGuessedFallbackUrl = true;
        }
      } else if (parts.length >= 2) {
        const guessedCountry = FlashscoreScraperService.FLASHSCORE_COUNTRY_ALIASES[parts[0]] || parts[0];
        baseLeagueUrl = `/football/${guessedCountry}/${parts.slice(1).join('-')}/`;
        isGuessedFallbackUrl = true;
      }
    }

    let resolvedTid =
      (typeof targetInput === 'object' ? targetInput.tournamentId : undefined) ||
      regEntry?.flashscoreTournamentId;
    let resolvedSid =
      (typeof targetInput === 'object' ? targetInput.tournamentStageId : undefined) ||
      regEntry?.flashscoreStageId;
    let feedText: string | null = null;
    let lastOutcome: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted' = 'empty';
    let lastHttpStatus: number | undefined;
    let lastFailedUrl: string | undefined;
    let lastErrorMessage: string | undefined;

    // 1. Direct fast path using ZE + ZC IDs from daily Flashscore feeds / league_registry
    if (resolvedTid && resolvedSid && !options?.signal?.aborted) {
      const directRes = await this.fetchDirectStandingsFeed(resolvedTid, resolvedSid, options?.signal);
      lastOutcome = directRes.status;
      lastHttpStatus = directRes.httpStatus;
      lastFailedUrl = directRes.failedUrl;
      lastErrorMessage = directRes.errorMessage;
      feedText = directRes.text;
    }

    // 2. HTML header resolution path (leaguePageHeaderData -> to_<tid>_<sid>_1)
    // Skip HTML fallback immediately if direct feed was rate-limited/blocked or signal aborted
    if (
      !feedText &&
      baseLeagueUrl &&
      lastOutcome !== 'blocked' &&
      lastOutcome !== 'aborted' &&
      !options?.signal?.aborted
    ) {
      const htmlRes = await this.resolveStandingsIdsFromHtml(`${baseLeagueUrl}standings/`, options?.signal);
      lastOutcome = htmlRes.status;
      lastHttpStatus = htmlRes.httpStatus ?? lastHttpStatus;
      lastFailedUrl = htmlRes.failedUrl ?? lastFailedUrl;
      lastErrorMessage = htmlRes.errorMessage ?? lastErrorMessage;
      const htmlInfo = htmlRes.data;
      if (htmlInfo) {
        if (htmlInfo.initialFeed) {
          feedText = htmlInfo.initialFeed;
          lastOutcome = 'ok';
        } else if (htmlInfo.tournamentId && htmlInfo.tournamentStageId && !options?.signal?.aborted) {
          resolvedTid = htmlInfo.tournamentId;
          resolvedSid = htmlInfo.tournamentStageId;
          const retryRes = await this.fetchDirectStandingsFeed(resolvedTid, resolvedSid, options?.signal);
          lastOutcome = retryRes.status;
          lastHttpStatus = retryRes.httpStatus ?? lastHttpStatus;
          lastFailedUrl = retryRes.failedUrl ?? lastFailedUrl;
          lastErrorMessage = retryRes.errorMessage ?? lastErrorMessage;
          feedText = retryRes.text;
        }
      }
    }

    options?.onNetworkOutcome?.(
      feedText ? 'ok' : options?.signal?.aborted ? 'aborted' : lastOutcome,
      {
        leagueCode: cleanCode,
        url: lastFailedUrl || baseLeagueUrl,
        httpStatus: lastHttpStatus,
        errorMessage: lastErrorMessage,
      }
    );

    if (!feedText) {
      // Only cache negative backoff for genuine empty/404 competitions — never poison valid leagues
      // when aborted, rate-limited (403/429), or hitting transient network timeouts.
      if (lastOutcome === 'empty' || lastOutcome === 'not_found') {
        db.upsertLeagueRegistryBatch([
          {
            leagueKey: cleanCode,
            leagueCode: cleanCode,
            leagueName: resolvedName,
            country: resolvedCountry,
            // Do not persist unverified fallback guesses that returned 404
            flashscoreUrl: isGuessedFallbackUrl && lastOutcome === 'not_found' ? undefined : baseLeagueUrl,
            flashscoreTournamentId: resolvedTid,
            flashscoreStageId: resolvedSid,
            noStandingsUntil: new Date(Date.now() + 6 * 3600_000).toISOString(),
          },
        ]);
      }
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
          noStandingsUntil: new Date(Date.now() + 12 * 3600_000).toISOString(),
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
   * Includes AbortSignal propagation, deadline guard, fresh-table skipping, priority ordering,
   * bounded HTML fallback, and a consecutive-failure circuit breaker so stalls cannot occur.
   */
  async syncAllCatalogStandings(
    onProgress?: (processed: number, total: number, saved: number) => void,
    options?: {
      shouldStop?: () => boolean;
      signal?: AbortSignal;
      deadlineMs?: number;
      skipFreshMs?: number;
      maxHtmlTargets?: number;
      /**
       * Melbet availability gate: when set, only leagues in this set are
       * attempted (leagues with at least one Melbet-available upcoming
       * match). Standings are league-level, so this is the per-league form
       * of "only scrape for matches on Melbet". Unset = previous behaviour.
       */
      onlyLeagueCodes?: Set<string>;
    }
  ): Promise<{
    totalAttempted: number;
    savedCount: number;
    skippedFresh?: number;
    aborted?: boolean;
    circuitBroken?: boolean;
  }> {
    const isStopped = () =>
      !isScrapingEnabled() ||
      !isSqliteEnabled() ||
      Boolean(options?.shouldStop?.()) ||
      Boolean(options?.signal?.aborted) ||
      (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs);

    if (isStopped()) {
      return { totalAttempted: 0, savedCount: 0, aborted: true };
    }

    type CatalogTarget = {
      leagueCode: string;
      leagueName: string;
      country: string;
      leagueUrl?: string;
      tournamentId?: string;
      tournamentStageId?: string;
      priority: number; // higher = scraped first (3=upcoming, 2=marquee, 1=catalog/discovered)
    };

    const dedupMap = new Map<string, CatalogTarget>();
    const urlMap = this.getKnownStandingsUrlMap();
    const skipFreshMs = options?.skipFreshMs !== undefined ? options.skipFreshMs : 6 * 3600_000;
    const nowMs = Date.now();

    // Load league_registry ONCE into a fast lookup Map (eliminates N full-table SQLite scans)
    const regByCode = new Map<string, LeagueRegistryEntry>();
    const noStandingsSkipCodes = new Set<string>();
    const freshStandingsSkipCodes = new Set<string>();
    for (const r of db.getLeagueRegistryAll()) {
      const code = r.leagueCode.toLowerCase();
      if (!regByCode.has(code)) {
        regByCode.set(code, r);
      }
      if (r.noStandingsUntil && Date.parse(r.noStandingsUntil) > nowMs) {
        noStandingsSkipCodes.add(code);
      }
      if (
        skipFreshMs > 0 &&
        r.lastStandingsSyncedAt &&
        (r.standingsTeamsCount || 0) > 0 &&
        nowMs - Date.parse(r.lastStandingsSyncedAt) < skipFreshMs
      ) {
        freshStandingsSkipCodes.add(code);
      }
    }

    // Never block standings indefinitely waiting on remote Melbet league listing
    if (!melbetOddsService.hasActiveMelbetLeaguesLoaded() && !isStopped()) {
      let melbetTimeout: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        melbetOddsService.getActiveMelbetLeagues({ signal: options?.signal }).catch(() => []),
        new Promise<void>((resolve) => {
          melbetTimeout = setTimeout(resolve, 4_500);
          if (typeof (melbetTimeout as any)?.unref === 'function') (melbetTimeout as any).unref();
        }),
      ]);
      if (melbetTimeout) clearTimeout(melbetTimeout);
    }

    if (isStopped()) {
      return { totalAttempted: 0, savedCount: 0, aborted: true };
    }

    const melbetLoaded = melbetOddsService.hasActiveMelbetLeaguesLoaded();
    const byCodeKey = new Map<string, CatalogTarget>();
    const activeUpcomingCodes = new Set<string>();
    let skippedFresh = 0;

    const mergeTarget = (candidate: CatalogTarget, enrichOnly = false) => {
      const normUrl = this.normalizeLeagueBasePath(candidate.leagueUrl);
      const normCode = cleanStr(candidate.leagueCode || '').toLowerCase().trim();
      if (!normCode || noStandingsSkipCodes.has(normCode)) return;
      if (freshStandingsSkipCodes.has(normCode)) {
        if (!dedupMap.has(`fresh:${normCode}`)) {
          skippedFresh++;
          dedupMap.set(`fresh:${normCode}`, candidate);
        }
        return;
      }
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
        if (candidate.priority > existing.priority) existing.priority = candidate.priority;
        if (!existing.tournamentId && candidate.tournamentId) existing.tournamentId = candidate.tournamentId;
        if (!existing.tournamentStageId && candidate.tournamentStageId) existing.tournamentStageId = candidate.tournamentStageId;
        if (!existing.leagueUrl && normUrl) existing.leagueUrl = normUrl;
        if (candidate.leagueName && candidate.leagueName.length > 0 && existing.leagueName === existing.leagueCode) {
          existing.leagueName = candidate.leagueName;
        }
        return;
      }

      if (enrichOnly) return;

      const regHit = regByCode.get(normCode);
      const entry: CatalogTarget = {
        ...candidate,
        leagueCode: normCode,
        leagueUrl: normUrl || this.normalizeLeagueBasePath(regHit?.flashscoreUrl),
        tournamentId: candidate.tournamentId || regHit?.flashscoreTournamentId,
        tournamentStageId: candidate.tournamentStageId || regHit?.flashscoreStageId,
      };
      dedupMap.set(key, entry);
      byCodeKey.set(normCode, entry);
    };

    // 1. Seed active upcoming leagues first (highest priority: 3)
    try {
      const activeUpcoming = db.getUpcomingFixtures({ skipSort: true, skipPredictionBlobs: true });
      for (const f of activeUpcoming) {
        if (!f.league || f.status === 'FINISHED' || f.status === 'CANCELLED') continue;
        const codeLower = cleanStr(f.league).toLowerCase();
        activeUpcomingCodes.add(codeLower);
        const parsedComp = this.parseCountryAndTournament(f.leagueName, undefined);
        mergeTarget({
          leagueCode: codeLower,
          leagueName: parsedComp.tournament || f.leagueName || f.league,
          country: parsedComp.country || 'International',
          leagueUrl: f.leagueUrl || urlMap[codeLower]?.path,
          priority: 3,
        });
      }
    } catch {}

    // 2. Seed marquee anchor leagues (priority: 2)
    for (const m of this.getMarqueeLeagues()) {
      const mapped = this.mapToLeagueCode(m.name, m.country);
      mergeTarget({
        leagueCode: mapped.code && mapped.code !== 'all' ? mapped.code : m.code,
        leagueName: mapped.name || m.name,
        country: m.country,
        leagueUrl: m.url,
        priority: 2,
      });
    }

    // 3. Seed canonical Melbet league list or cold-start catalog (priority: 1)
    if (melbetLoaded) {
      for (const ml of melbetOddsService.getCachedMelbetLeagues()) {
        const codeLower = cleanStr(ml.code).toLowerCase();
        mergeTarget({
          leagueCode: codeLower,
          leagueName: ml.name,
          country: ml.country || 'International',
          leagueUrl: urlMap[codeLower]?.path,
          priority: activeUpcomingCodes.has(codeLower) ? 3 : 1,
        });
      }
    } else {
      for (const g of GLOBAL_LEAGUES_DATASET) {
        const codeLower = g.code.toLowerCase();
        const mapped = urlMap[codeLower];
        mergeTarget({
          leagueCode: codeLower,
          leagueName: g.name,
          country: g.country || 'International',
          leagueUrl: mapped?.path,
          priority: activeUpcomingCodes.has(codeLower) ? 3 : 1,
        });
      }
    }

    // 4. Attach Flashscore ZE+ZC IDs & URLs discovered from raw feeds / league_registry
    const discovered = db.getDiscoveredTournamentsFromDb();
    for (const item of discovered) {
      const mapped = this.mapToLeagueCode(item.tournament, item.country);
      const rawCleanName = item.tournament.includes(':')
        ? item.tournament.slice(item.tournament.indexOf(':') + 1).trim()
        : item.tournament.trim();
      const codeLower = (item.leagueCode || mapped.code).toLowerCase();

      mergeTarget(
        {
          leagueCode: codeLower,
          leagueName: rawCleanName || mapped.name,
          country: item.country || 'International',
          leagueUrl: item.leagueUrl,
          tournamentId: item.tournamentId,
          tournamentStageId: item.tournamentStageId,
          priority: activeUpcomingCodes.has(codeLower) ? 3 : 1,
        },
        false
      );
    }

    // Filter out fresh placeholder keys before scheduling network work
    const targets = Array.from(dedupMap.entries())
      .filter(([k]) => !k.startsWith('fresh:'))
      .map(([, v]) => v)
      .filter(
        (t) =>
          !options?.onlyLeagueCodes ||
          options.onlyLeagueCodes.has(cleanStr(t.leagueCode || '').toLowerCase())
      );

    // Direct ZE+ZC feed targets execute fast; HTML-only fallback targets are prioritized & capped
    const isCupOrKnockout = (name: string, code: string): boolean => {
      const s = `${name} ${code}`.toLowerCase();
      return /\b(cup|copa|coppa|coupe|pokal|ta[cç]a|beker|trophy|shield|play-?offs?|knockout|qualification|friendly|friendlies)\b/i.test(s);
    };
    const directTargets = targets
      .filter((t) => Boolean(t.tournamentId && t.tournamentStageId))
      .sort((a, b) => b.priority - a.priority);
    // HTML-only targets are uncapped now (was max 24/50): every catalog
    // league is attempted, rotated by a persisted cursor so a sync cut short
    // by its safety watchdog covers a different slice next time. An explicit
    // maxHtmlTargets option is still honoured when a caller passes one.
    const htmlTargetsAll = targets
      .filter((t) => !(t.tournamentId && t.tournamentStageId) && !isCupOrKnockout(t.leagueName, t.leagueCode))
      .sort((a, b) => b.priority - a.priority || a.leagueCode.localeCompare(b.leagueCode));
    const htmlTargets =
      options?.maxHtmlTargets !== undefined && options.maxHtmlTargets > 0
        ? htmlTargetsAll.slice(0, options.maxHtmlTargets)
        : rotateListAfterCursor(
            htmlTargetsAll,
            (t) => t.leagueCode,
            readRotationCursor(STANDINGS_ROTATION_CURSOR_KEY)
          );

    const totalAttempted = directTargets.length + htmlTargets.length;
    let processed = 0;
    let savedCount = 0;
    let consecutiveNetworkFailures = 0;
    let consecutiveBlocked = 0;
    let totalNetworkFailures = 0;
    let circuitBroken = false;
    const maxConsecutiveNetworkFailures = runtimeConstraints.isLowMemoryMode ? 6 : 10;
    const maxConsecutiveBlocked = 3;

    const handleNetworkOutcome = (
      outcome: 'ok' | 'empty' | 'not_found' | 'blocked' | 'network_error' | 'aborted',
      meta?: { leagueCode: string; url?: string; httpStatus?: number; errorMessage?: string }
    ) => {
      if (outcome === 'aborted') return;
      if (outcome === 'blocked') {
        consecutiveBlocked++;
        consecutiveNetworkFailures++;
        totalNetworkFailures++;
      } else if (outcome === 'network_error') {
        consecutiveNetworkFailures++;
        totalNetworkFailures++;
      } else {
        consecutiveNetworkFailures = 0;
        consecutiveBlocked = 0;
      }

      if (
        loggerService.isSyncVerboseMode() &&
        (outcome === 'blocked' ||
          (outcome === 'network_error' && (totalNetworkFailures <= 15 || totalNetworkFailures % 10 === 0)))
      ) {
        loggerService.addLog({
          level: outcome === 'blocked' ? 'ERROR' : 'WARN',
          category: 'SCRAPER',
          source: 'StandingsSync',
          message: `Standings ${outcome} for ${meta?.leagueCode || 'league'}: ${meta?.errorMessage || outcome}`,
          details: {
            ...meta,
            outcome,
            consecutiveBlocked,
            consecutiveNetworkFailures,
            totalNetworkFailures,
          },
        });
      }

      if (
        consecutiveBlocked >= maxConsecutiveBlocked ||
        consecutiveNetworkFailures >= maxConsecutiveNetworkFailures
      ) {
        circuitBroken = true;
      }
    };

    const runBatches = async (
      list: CatalogTarget[],
      concurrency: number,
      allowDiscoveryForPriority: boolean,
      onAttempt?: (t: CatalogTarget) => void
    ) => {
      for (let i = 0; i < list.length; i += concurrency) {
        if (isStopped() || circuitBroken) break;
        const batch = list.slice(i, i + concurrency);
        await Promise.allSettled(
          batch.map(async (t) => {
            if (isStopped() || circuitBroken) return;
            try {
              const table = await this.fetchAndSaveLeagueStandings(t, {
                signal: options?.signal,
                regEntry: regByCode.get(t.leagueCode) ?? null,
                urlMap,
                skipFreshMs,
                allowHtmlDiscovery: allowDiscoveryForPriority && t.priority >= 2,
                onNetworkOutcome: handleNetworkOutcome,
              });
              if (table && table.table.length > 0) {
                savedCount++;
              }
            } catch (standItemErr: any) {
              if (loggerService.isSyncVerboseMode()) {
                loggerService.addLog({
                  level: 'WARN',
                  category: 'SCRAPER',
                  source: 'StandingsSync',
                  message: `Standings exception for ${t.leagueCode}: ${standItemErr?.message || standItemErr}`,
                  details: formatErrorDetails(standItemErr, { leagueCode: t.leagueCode, url: t.leagueUrl }),
                });
              }
            } finally {
              onAttempt?.(t);
              processed++;
              onProgress?.(processed, totalAttempted, savedCount);
            }
          })
        );
        // Yield event loop between batches so HTTP/heartbeat/timers never starve
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };

    await runBatches(directTargets, runtimeConstraints.isLowMemoryMode ? 3 : 8, false);
    let lastHtmlTargetCode = '';
    if (!isStopped() && !circuitBroken) {
      await runBatches(htmlTargets, runtimeConstraints.isLowMemoryMode ? 2 : 5, true, (t) => {
        lastHtmlTargetCode = t.leagueCode;
      });
    }
    // Advance the rotation cursor to the last HTML target attempted, so the
    // next sync starts after it.
    if (lastHtmlTargetCode) {
      writeRotationCursor(STANDINGS_ROTATION_CURSOR_KEY, lastHtmlTargetCode);
    }

    const aborted = isStopped();
    if (circuitBroken) {
      loggerService.addLog({
        level: 'ERROR',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Standings sync circuit breaker tripped early (${savedCount}/${processed} saved, ${consecutiveBlocked} blocked, ${consecutiveNetworkFailures} consecutive failures)`,
        details: {
          savedCount,
          processed,
          totalAttempted,
          skippedFresh,
          consecutiveBlocked,
          consecutiveNetworkFailures,
          totalNetworkFailures,
        },
      });
    } else {
      loggerService.addLog({
        level: aborted || totalNetworkFailures > 0 ? 'WARN' : 'SUCCESS',
        category: 'SCRAPER',
        source: 'FlashscoreScraper',
        message: `Synchronized league standings tables for ${savedCount}/${totalAttempted} competitions (${skippedFresh} fresh skipped${aborted ? ', deadline reached' : ''})`,
        details: {
          savedCount,
          totalAttempted,
          skippedFresh,
          totalNetworkFailures,
          directTargets: directTargets.length,
          htmlTargets: htmlTargets.length,
          aborted,
        },
      });
    }

    return { totalAttempted, savedCount, skippedFresh, aborted, circuitBroken };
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

    const getTableRows = (raw: any): any[] => {
      const tableData = Array.isArray(raw?.table)
        ? raw.table
        : Array.isArray(raw?.standings)
        ? raw.standings
        : [];
      if (tableData.length > 0) return tableData;
      if (Array.isArray(raw?.groups) && raw.groups.length > 0) {
        return raw.groups.flatMap((g: any) => (Array.isArray(g?.table) ? g.table : []));
      }
      return [];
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
      const effectiveTable =
        tableData.length > 0
          ? tableData
          : groupsData.flatMap((g: any) => (Array.isArray(g?.table) ? g.table : []));
      return {
        leagueCode: raw.leagueCode || cleanCode,
        leagueName: raw.leagueName || cleanCode.replace(/_/g, ' ').toUpperCase(),
        country: raw.country || 'LEAGUE',
        leagueUrl: raw.leagueUrl,
        season: raw.season || getCurrentSeason(),
        updatedAt: raw.updatedAt || new Date().toISOString(),
        source: 'FLASHSCORE_SCRAPED',
        table: effectiveTable,
        groups: groupsData,
      };
    };

    const hasTeamMatch = (raw: any): boolean => {
      if (!homeTarget && !awayTarget) return true;
      const rows = getTableRows(raw);
      return hasTeamInTable(rows, homeTarget) || hasTeamInTable(rows, awayTarget);
    };

    const dbStandings = db.getLeagueStandings(cleanCode, ctx?.leagueUrl, ctx?.leagueName);
    if (dbStandings && getTableRows(dbStandings).length > 0 && hasTeamMatch(dbStandings)) {
      return formatFound(dbStandings);
    }

    // Secondary lookup across all persisted league standings using URL / name / team overlap
    if (ctx?.leagueUrl || ctx?.leagueName || homeTarget || awayTarget) {
      const allTables = db.getAllLeagueStandingsTables();
      const normCtxUrl = ctx?.leagueUrl ? ctx.leagueUrl.trim().replace(/\/+$/, '').toLowerCase() : '';
      const normCtxName = ctx?.leagueName ? ctx.leagueName.trim().toLowerCase() : '';

      if (normCtxUrl) {
        const urlCandidates = allTables.filter(
          (t) => t.leagueUrl && t.leagueUrl.trim().replace(/\/+$/, '').toLowerCase() === normCtxUrl
        );
        const byUrl =
          homeTarget || awayTarget
            ? urlCandidates.find((t) => hasTeamMatch(t))
            : urlCandidates[0];
        if (byUrl) return formatFound(byUrl);
      }

      if (homeTarget && awayTarget) {
        // Prefer table matching leagueName/code where both teams appear
        const matchingBoth = allTables.filter((t) => {
          const rows = getTableRows(t);
          return hasTeamInTable(rows, homeTarget) && hasTeamInTable(rows, awayTarget);
        });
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

      if (homeTarget || awayTarget) {
        const countryToken = (cleanCode.split('_')[0] || '').toLowerCase();
        const domesticMatches = allTables.filter((t) => {
          const rows = getTableRows(t);
          if (!(hasTeamInTable(rows, homeTarget) || hasTeamInTable(rows, awayTarget))) return false;
          const tCountry = String(t.country || '').toLowerCase().replace(/\s+/g, '_');
          const tCode = String(t.leagueCode || '').toLowerCase();
          const sameCountry =
            Boolean(countryToken && countryToken.length >= 3) &&
            (tCountry === countryToken || tCode.startsWith(`${countryToken}_`));
          const isCup = /\b(cup|copa|coupe|pokal|champions|confederation|europa|conference)\b/i.test(
            `${t.leagueCode} ${t.leagueName}`
          );
          return sameCountry && !isCup;
        });
        if (domesticMatches.length === 1) {
          return formatFound(domesticMatches[0]);
        }
        if (domesticMatches.length > 1) {
          const tierMatch = domesticMatches.find((t) => {
            const ln = (t.leagueName || '').toLowerCase();
            return (normCtxName && (ln.includes(normCtxName) || normCtxName.includes(ln))) || t.leagueCode.toLowerCase() === cleanCode;
          });
          return formatFound(tierMatch || domesticMatches[0]);
        }
      }
    }

    // On-demand fetch once from Flashscore when missing from SQLite (or when existing row didn't contain either team)
    const isLikelyNonTableComp =
      /\b(cup|copa|coupe|pokal|ta[çc]a|coppa|super[_ ]?cup|shield|trophy|friendly|friendlies|qualif)/i.test(
        `${cleanCode} ${ctx?.leagueName || ''}`
      );
    if (isScrapingEnabled() && !isLikelyNonTableComp && cleanCode) {
      const reqKey = `${cleanCode}|${ctx?.leagueUrl || ''}`;
      let pending = this.inFlightStandingsRequests.get(reqKey);
      if (!pending) {
        pending = (async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          try {
            return await this.fetchAndSaveLeagueStandings(
              {
                leagueCode: cleanCode,
                leagueName: ctx?.leagueName,
                leagueUrl: ctx?.leagueUrl,
              },
              {
                signal: controller.signal,
                allowHtmlDiscovery: true,
              }
            );
          } catch {
            return null;
          } finally {
            clearTimeout(timer);
            this.inFlightStandingsRequests.delete(reqKey);
          }
        })();
        this.inFlightStandingsRequests.set(reqKey, pending);
      }
      const fetched = await pending;
      if (fetched && getTableRows(fetched).length > 0) {
        return formatFound(fetched);
      }
    }

    if (dbStandings && getTableRows(dbStandings).length > 0) {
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
