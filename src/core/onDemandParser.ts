import { db } from './db.js';
import {
  parseFeedText,
  parseHeadToHeadFeedText,
  buildFallbackH2HFromHistoricalDb,
  mergeH2HMeasurements,
  H2H_PARSER_VERSION,
  ScrapedRawMatch,
} from './feedParser.js';
import { cleanFixtureId, HeadToHeadMeasurement } from './types.js';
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
    const existingScraped = db.getFlashscoreScrapedMatchById(fixtureId);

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
   */
  public static async getParsedH2H(
    fixtureId: string,
    fixtureHomeTeam?: string,
    fixtureAwayTeam?: string
  ): Promise<HeadToHeadMeasurement | null> {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const cleanId = cleanFixtureId(fixtureId);

    const hasTenEach = (m?: HeadToHeadMeasurement | null): boolean =>
      Boolean(
        m &&
          (m.homeRecentMatches?.length ?? 0) >= 10 &&
          (m.awayRecentMatches?.length ?? 0) >= 10
      );

    // 1. Check if complete measurement is already saved in local SQLite cache
    const storedMeasurement = db.getPredictionMeasurement(cleanId) || db.getPredictionMeasurement(fixtureId);
    if (
      storedMeasurement &&
      (storedMeasurement.parserVersion || 0) >= H2H_PARSER_VERSION &&
      (hasTenEach(storedMeasurement) || !isScrapingEnabled())
    ) {
      return storedMeasurement;
    }

    // 2. Check local raw feed text in SQLite, or fetch from Flashscore when scraping is enabled
    let rawData = await db.getRawFeedAsync(cleanId);
    if (isScrapingEnabled() && (!rawData || !rawData.rawText || (!rawData.rawText.includes('KB÷') && !rawData.rawText.includes('KC÷')))) {
      const scraped = await flashscoreScraperService.getMatchHeadToHead(cleanId, fixtureHomeTeam, fixtureAwayTeam);
      if (
        scraped &&
        (scraped.matchesCount > 0 ||
          scraped.homeRecentMatches?.length ||
          scraped.awayRecentMatches?.length ||
          scraped.recentH2H?.length)
      ) {
        return scraped;
      }
      rawData = await db.getRawFeedAsync(cleanId);
    }

    let parsedMeasurement: HeadToHeadMeasurement | null = null;
    if (rawData && rawData.rawText && (rawData.rawText.includes('KB÷') || rawData.rawText.includes('KC÷'))) {
      parsedMeasurement = parseHeadToHeadFeedText(rawData.rawText, cleanId, fixtureHomeTeam, fixtureAwayTeam);
    }

    const baseMeasurement = parsedMeasurement || storedMeasurement || null;
    if (baseMeasurement && hasTenEach(baseMeasurement) && (baseMeasurement.recentH2H?.length ?? 0) > 0) {
      db.savePredictionMeasurement(cleanId, baseMeasurement);
      return baseMeasurement;
    }

    // 3. Fallback / Top-up: Calculate H2H directly from local SQLite historical + scraped matches database
    let homeTeam = fixtureHomeTeam || '';
    let awayTeam = fixtureAwayTeam || '';
    if (!homeTeam || !awayTeam) {
      const f = db.getFixtureById(cleanId) || db.getFlashscoreScrapedMatchById(cleanId);
      if (f) {
        homeTeam = homeTeam || (f as any).homeTeam || (f as any).home?.name || '';
        awayTeam = awayTeam || (f as any).awayTeam || (f as any).away?.name || '';
      }
    }

    if (homeTeam || awayTeam) {
      const homeHist = homeTeam ? db.getTeamHistoricalMatches(homeTeam, 20) : [];
      const awayHist = awayTeam ? db.getTeamHistoricalMatches(awayTeam, 20) : [];
      const directH2H = homeTeam && awayTeam ? db.getDirectH2HHistoricalMatches(homeTeam, awayTeam, 15) : [];

      const fallbackMeasurement = buildFallbackH2HFromHistoricalDb(
        homeTeam,
        awayTeam,
        homeHist,
        awayHist,
        directH2H,
        { computeSwingMultipliers: false }
      );

      const merged = mergeH2HMeasurements(baseMeasurement, fallbackMeasurement, homeTeam, awayTeam) || fallbackMeasurement;
      db.savePredictionMeasurement(cleanId, merged);
      return merged;
    }

    return baseMeasurement;
  }
}

