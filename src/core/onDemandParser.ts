import { db } from './db.js';
import {
  parseFeedText,
  parseHeadToHeadFeedText,
  buildFallbackH2HFromHistoricalDb,
  mergeH2HMeasurements,
  isPopulatedH2HMeasurement,
  H2H_PARSER_VERSION,
  ScrapedRawMatch,
} from './feedParser.js';
import { cleanFixtureId, HeadToHeadMeasurement, TeamFormMatch } from './types.js';
import { isSimulationLeague } from './leagueMapper.js';
import { loggerService } from '../services/loggerService.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import { isSqliteEnabled } from './sqliteClient.js';
import { isScrapingEnabled } from './scrapingGate.js';

export class OnDemandParser {
  /**
   * Parses raw match metadata and basic statistics on-demand for a given fixture ID from local SQLite database
   */
  public static async getParsedMatch(fixtureId: string): Promise<ScrapedRawMatch | null> {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const cleanId = cleanFixtureId(fixtureId);

    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'OnDemandParser',
      message: `Extracting match data on demand from local SQLite database for fixture ${cleanId}`,
    });

    // 1. Primary lookup: Local SQLite raw feeds table
    let rawData = await db.getRawFeedAsync(cleanId);
    if (rawData && rawData.rawText) {
      const matches = parseFeedText(rawData.rawText);
      const found = matches.find((m) => m.matchId === cleanId) || null;
      if (found && !isSimulationLeague(undefined, found.tournament, found.country, found.leagueUrl, found.tournament, found.homeTeam, found.awayTeam)) {
        loggerService.addLog({
          level: 'SUCCESS',
          category: 'DATABASE',
          source: 'OnDemandParser',
          message: `Successfully parsed match from local raw feed: ${found.homeTeam} vs ${found.awayTeam}`,
        });
        return found;
      }
    }

    // 2. Secondary lookup: Local SQLite scraped matches table (indexed single-row lookup)
    let existingScraped = db.getFlashscoreScrapedMatchById(fixtureId);
    if (!existingScraped) {
      const fixtureForPairing = db.getFixtureById(fixtureId) || db.getFixtureById(cleanId);
      if (fixtureForPairing) {
        const fsId = db.findFlashscoreMatchIdByTeams(
          fixtureForPairing.homeTeam,
          fixtureForPairing.awayTeam,
          fixtureForPairing.matchDate,
          { div: fixtureForPairing.league, leagueName: fixtureForPairing.leagueName, stage: fixtureForPairing.stage }
        );
        if (fsId) {
          existingScraped = db.getFlashscoreScrapedMatchById(fsId);
        }
      }
    }

    if (
      existingScraped &&
      !isSimulationLeague(
        undefined,
        existingScraped.leagueName || existingScraped.stage,
        existingScraped.country,
        undefined,
        existingScraped.stage,
        existingScraped.home?.name,
        existingScraped.away?.name
      )
    ) {
      const homeScore = existingScraped.result?.home !== undefined ? parseInt(existingScraped.result.home, 10) : undefined;
      const awayScore = existingScraped.result?.away !== undefined ? parseInt(existingScraped.result.away, 10) : undefined;
      return {
        matchId: existingScraped.matchId,
        timestamp: Math.floor(Date.now() / 1000),
        tournament: existingScraped.stage || existingScraped.leagueName || 'League',
        country: existingScraped.country || 'International',
        homeTeam: existingScraped.home.name,
        awayTeam: existingScraped.away.name,
        homeScore,
        awayScore,
        statusCode: existingScraped.status === 'FINISHED' ? '3' : existingScraped.status === 'LIVE' ? '2' : '1',
        statistics: existingScraped.statistics || [],
      };
    }

    // 3. Tertiary lookup: Local SQLite upcoming or historical fixtures table
    const fixture = db.getFixtureById(fixtureId) || db.getFixtureById(cleanId);
    if (fixture && !isSimulationLeague(fixture.league, fixture.leagueName, undefined, fixture.leagueUrl, fixture.stage, fixture.homeTeam, fixture.awayTeam)) {
      return {
        matchId: cleanId,
        timestamp: fixture.timestamp || Math.floor(Date.now() / 1000),
        tournament: fixture.leagueName || fixture.league || 'League',
        country: 'International',
        homeTeam: fixture.homeTeam,
        awayTeam: fixture.awayTeam,
        homeScore: fixture.score?.home,
        awayScore: fixture.score?.away,
        statusCode: fixture.status === 'FINISHED' ? '3' : fixture.status === 'LIVE' ? '2' : '1',
        statistics: [],
      };
    }

    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'OnDemandParser',
      message: `Match data not available in local SQLite database for fixture ${cleanId}`,
    });
    return null;
  }

  /**
   * Parses raw Head-to-Head (H2H) and recent team form on-demand from 100% local SQLite database
   * (with optional live Flashscore top-up when scraping is enabled).
   */
  public static async getParsedH2H(
    fixtureId: string,
    fixtureHomeTeam?: string,
    fixtureAwayTeam?: string,
    competitionContext?: { div?: string | null; leagueName?: string | null; stage?: string | null }
  ): Promise<HeadToHeadMeasurement | null> {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const cleanId = cleanFixtureId(fixtureId);

    // Resolve homeTeam / awayTeam + competition context early so cohort-isolated lookups work even when caller only passed an ID
    let homeTeam = fixtureHomeTeam || '';
    let awayTeam = fixtureAwayTeam || '';
    let resolvedComp = competitionContext ? { ...competitionContext } : undefined;
    if (!homeTeam || !awayTeam || !resolvedComp?.leagueName) {
      const f =
        db.getFixtureById(fixtureId) ||
        db.getFixtureById(cleanId) ||
        db.getFlashscoreScrapedMatchById(fixtureId) ||
        db.getFlashscoreScrapedMatchById(cleanId);
      if (f) {
        homeTeam = homeTeam || (f as any).homeTeam || (f as any).home?.name || '';
        awayTeam = awayTeam || (f as any).awayTeam || (f as any).away?.name || '';
        resolvedComp = {
          div: resolvedComp?.div || (f as any).league || undefined,
          leagueName: resolvedComp?.leagueName || (f as any).leagueName || undefined,
          stage: resolvedComp?.stage || (f as any).stage || undefined,
        };
      }
    }

    const hasTenEach = (m?: HeadToHeadMeasurement | null): boolean =>
      Boolean(
        m &&
          (m.homeRecentMatches?.length ?? 0) >= 10 &&
          (m.awayRecentMatches?.length ?? 0) >= 10
      );

    // 1. Check if complete measurement is already saved in local SQLite cache (supports paired IDs + team pairs)
    const storedMeasurement =
      db.getPredictionMeasurement(fixtureId, homeTeam, awayTeam, resolvedComp) ||
      db.getPredictionMeasurement(cleanId, homeTeam, awayTeam, resolvedComp);
    if (
      storedMeasurement &&
      isPopulatedH2HMeasurement(storedMeasurement) &&
      (storedMeasurement.parserVersion || 0) >= H2H_PARSER_VERSION &&
      hasTenEach(storedMeasurement) &&
      (storedMeasurement.recentH2H?.length ?? 0) > 0
    ) {
      return storedMeasurement;
    }

    // Resolve paired Flashscore match ID so raw feed lookups work for mb_* and paired fixtures too
    const fsId = homeTeam || awayTeam ? db.findFlashscoreMatchIdByTeams(homeTeam, awayTeam, undefined, resolvedComp) : null;
    const extraFeedIds = fsId ? [fsId] : undefined;

    // 2. Check local raw feed text in SQLite, or fetch from Flashscore when scraping is enabled
    let rawData = await db.getRawFeedAsync(cleanId, extraFeedIds);
    if (
      isScrapingEnabled() &&
      (!rawData || !rawData.rawText || (!rawData.rawText.includes('KB÷') && !rawData.rawText.includes('KC÷')))
    ) {
      const scraped = await flashscoreScraperService.getMatchHeadToHead(fixtureId, homeTeam, awayTeam, resolvedComp);
      if (isPopulatedH2HMeasurement(scraped) && hasTenEach(scraped) && (scraped?.recentH2H?.length ?? 0) > 0) {
        return scraped;
      }
      rawData = await db.getRawFeedAsync(cleanId, extraFeedIds);
    }

    let parsedMeasurement: HeadToHeadMeasurement | null = null;
    if (rawData && rawData.rawText && (rawData.rawText.includes('KB÷') || rawData.rawText.includes('KC÷'))) {
      parsedMeasurement = parseHeadToHeadFeedText(rawData.rawText, fsId || cleanId, homeTeam, awayTeam, resolvedComp);
    }

    const baseMeasurement = mergeH2HMeasurements(parsedMeasurement, storedMeasurement, homeTeam, awayTeam);
    if (
      baseMeasurement &&
      isPopulatedH2HMeasurement(baseMeasurement) &&
      hasTenEach(baseMeasurement) &&
      (baseMeasurement.recentH2H?.length ?? 0) > 0
    ) {
      db.savePredictionMeasurement(cleanId, baseMeasurement);
      if (fsId && fsId !== cleanId) {
        db.savePredictionMeasurement(fsId, baseMeasurement);
      }
      return baseMeasurement;
    }

    // 3. Fallback / Top-up: Calculate H2H directly from local SQLite historical, scraped, finished predictions, & team cache
    if (homeTeam || awayTeam) {
      const homeHist = homeTeam ? db.getTeamHistoricalMatches(homeTeam, 20, resolvedComp) : [];
      const awayHist = awayTeam ? db.getTeamHistoricalMatches(awayTeam, 20, resolvedComp) : [];
      const directH2H = homeTeam && awayTeam ? db.getDirectH2HHistoricalMatches(homeTeam, awayTeam, 15, resolvedComp) : [];

      const fallbackMeasurement = buildFallbackH2HFromHistoricalDb(
        homeTeam,
        awayTeam,
        homeHist,
        awayHist,
        directH2H,
        { computeSwingMultipliers: false, competitionContext: resolvedComp }
      );

      // Supplement from cached team form entries across prediction_measurements_cache if historical DB has < 15 rows
      let cacheSupplement: HeadToHeadMeasurement | null = null;
      const homeCachedForm: TeamFormMatch[] =
        homeTeam && (fallbackMeasurement.homeRecentMatches?.length ?? 0) < 15
          ? db.getTeamRecentMatchesFromCache(homeTeam, 20, resolvedComp)
          : [];
      const awayCachedForm: TeamFormMatch[] =
        awayTeam && (fallbackMeasurement.awayRecentMatches?.length ?? 0) < 15
          ? db.getTeamRecentMatchesFromCache(awayTeam, 20, resolvedComp)
          : [];
      if (homeCachedForm.length > 0 || awayCachedForm.length > 0) {
        cacheSupplement = {
          matchesCount: 0,
          homeWins: 0,
          draws: 0,
          awayWins: 0,
          homeGoalsAvg: 0,
          awayGoalsAvg: 0,
          h2hMultiplierHome: 1.0,
          h2hMultiplierAway: 1.0,
          recentH2H: [],
          homeClub: homeTeam,
          awayClub: awayTeam,
          homeRecentMatches: homeCachedForm,
          awayRecentMatches: awayCachedForm,
          parserVersion: H2H_PARSER_VERSION,
        };
      }

      const withCache = mergeH2HMeasurements(fallbackMeasurement, cacheSupplement, homeTeam, awayTeam) || fallbackMeasurement;
      const merged = mergeH2HMeasurements(baseMeasurement, withCache, homeTeam, awayTeam) || withCache;

      if (isPopulatedH2HMeasurement(merged)) {
        db.savePredictionMeasurement(cleanId, merged);
        if (fixtureId !== cleanId) {
          db.savePredictionMeasurement(fixtureId, merged);
        }
        if (fsId && fsId !== cleanId) {
          db.savePredictionMeasurement(fsId, merged);
        }
        return merged;
      }
    }

    return isPopulatedH2HMeasurement(baseMeasurement) ? baseMeasurement : null;
  }
}

