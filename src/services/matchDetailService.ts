import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { cleanFixtureId, DEFAULT_ENGINE_SETTINGS, Fixture, HeadToHeadMeasurement, TeamFormMatch, TeamStatsSummary } from '../core/types.js';
import { getRelativeDateStr, isMatchStarted, normalizeDateStr } from '../core/dateUtils.js';
import { convertHistoricalMatchToFixture, flashscoreScraperService } from './flashscoreScraperService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { OnDemandParser } from '../core/onDemandParser.js';
import {
  isPopulatedH2HMeasurement,
  mergeH2HMeasurements,
  H2H_PARSER_VERSION,
} from '../core/feedParser.js';
import { ApexEngine } from '../core/poisson.js';
import { inferEffectiveMinDepthFromPrediction } from '../core/poissonMarkets.js';
import { ServerEngine } from '../core/serverEngine.js';
import { isSimulationLeague } from '../core/leagueMapper.js';
import { hasMinOddsFloorViolation, isDisallowedMarketKey } from '../core/marketEvaluator.js';
import { resolveTierRuleFallback, toLeagueRuleContext } from '../core/leagueRules.js';
import { loggerService } from './loggerService.js';

function withTimeoutFallback<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, timeoutMs);
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

function buildFallbackTeamStats(teamName: string, recentMatches: TeamFormMatch[]): TeamStatsSummary {
  const goalsScored = recentMatches.reduce((acc, m) => acc + (m.goalsFor || 0), 0);
  const goalsConceded = recentMatches.reduce((acc, m) => acc + (m.goalsAgainst || 0), 0);
  const matchesPlayed = recentMatches.length;

  return {
    teamName,
    homeAttack: 1.0,
    homeDefense: 1.0,
    awayAttack: 1.0,
    awayDefense: 1.0,
    recentForm: recentMatches.map((m) => m.result).slice(0, 5),
    formScore: 1.0,
    matchesPlayed,
    goalsScored,
    goalsConceded,
    avgGoalsScored: matchesPlayed > 0 ? Number((goalsScored / matchesPlayed).toFixed(2)) : 0,
    avgGoalsConceded: matchesPlayed > 0 ? Number((goalsConceded / matchesPlayed).toFixed(2)) : 0,
    recentMatches,
  };
}

/**
 * Resolves full fixture details on-demand across predictions DB, upcoming DB,
 * indexed scraped/historical rows, H2H measurements, odds, and fallback team stats.
 */
export async function getMatchDetailById(fixtureId: string): Promise<Fixture | null> {
  if (!isSqliteEnabled()) {
    return null;
  }
  await db.init();
  await predictionsDb.init();

  const cleanId = cleanFixtureId(fixtureId);
  let stored =
    predictionsDb.getPredictionById(fixtureId) ||
    predictionsDb.getPredictionById(cleanId) ||
    db.getFixtureById(fixtureId) ||
    db.getFixtureById(cleanId);

  if (!stored) {
    const foundScraped = db.getFlashscoreScrapedMatchById(fixtureId);
    if (foundScraped) {
      const homeScore =
        foundScraped.result?.home !== undefined ? parseInt(foundScraped.result.home, 10) : undefined;
      const awayScore =
        foundScraped.result?.away !== undefined ? parseInt(foundScraped.result.away, 10) : undefined;
      stored = {
        id: `fs_${foundScraped.matchId}`,
        providerId: 'FLASHSCORE',
        league: foundScraped.leagueName || foundScraped.stage || 'FLASHSCORE',
        leagueName: foundScraped.leagueName || foundScraped.stage || 'FLASHSCORE',
        matchDate: normalizeDateStr(foundScraped.date ? foundScraped.date.slice(0, 10) : getRelativeDateStr(0)),
        kickOffTime:
          foundScraped.date && foundScraped.date.length > 10 ? foundScraped.date.slice(11, 16) : 'FT',
        homeTeam: foundScraped.home.name,
        awayTeam: foundScraped.away.name,
        status:
          foundScraped.status === 'FINISHED'
            ? 'FINISHED'
            : foundScraped.status === 'LIVE'
            ? 'LIVE'
            : 'SCHEDULED',
        score:
          homeScore !== undefined && awayScore !== undefined
            ? { home: homeScore, away: awayScore }
            : undefined,
        statistics: foundScraped.statistics || [],
        information: foundScraped.information || [],
      };
    }
  }

  if (!stored) {
    const foundHist = db.getHistoricalMatchById(fixtureId);
    if (foundHist) {
      stored = convertHistoricalMatchToFixture(foundHist);
    }
  }

  if (!stored) {
    const parsedMatch = await OnDemandParser.getParsedMatch(fixtureId);
    if (parsedMatch) {
      const homeScore = parsedMatch.homeScore;
      const awayScore = parsedMatch.awayScore;
      const isFin = parsedMatch.statusCode === '3';
      const isLive = parsedMatch.statusCode === '2';
      stored = {
        id: `fs_${parsedMatch.matchId}`,
        providerId: 'FLASHSCORE',
        league: parsedMatch.tournament || 'FLASHSCORE',
        leagueName: parsedMatch.tournament || 'FLASHSCORE',
        matchDate: normalizeDateStr(
          parsedMatch.timestamp
            ? new Date(parsedMatch.timestamp * 1000).toISOString().slice(0, 10)
            : getRelativeDateStr(0)
        ),
        kickOffTime: isFin
          ? 'FT'
          : parsedMatch.timestamp
          ? new Date(parsedMatch.timestamp * 1000).toISOString().slice(11, 16)
          : '19:00',
        timestamp: parsedMatch.timestamp,
        homeTeam: parsedMatch.homeTeam,
        awayTeam: parsedMatch.awayTeam,
        status: isFin ? 'FINISHED' : isLive ? 'LIVE' : 'SCHEDULED',
        score:
          homeScore !== undefined && awayScore !== undefined
            ? { home: homeScore, away: awayScore }
            : undefined,
        statistics: parsedMatch.statistics || [],
      };
    }
  }

  if (!stored || isSimulationLeague(stored.league, stored.leagueName, undefined, stored.leagueUrl, stored.stage, stored.homeTeam, stored.awayTeam)) {
    loggerService.addLog({
      level: 'WARN',
      category: 'DATA_FETCH',
      source: 'MatchDetail',
      message: `Fixture ${fixtureId} not found in database for match detail`,
    });
    return null;
  }

  if (!stored.prediction) {
    const pairedIds = db.findPairedFixtureIds(fixtureId, stored.homeTeam, stored.awayTeam);
    const predMap = predictionsDb.getPredictionsByIds([fixtureId, cleanId, ...pairedIds]);
    let predStored =
      predMap.get(fixtureId) ||
      predMap.get(cleanId) ||
      Array.from(predMap.values()).find((p) => Boolean(p?.prediction)) ||
      null;

    if (!predStored && stored.homeTeam && stored.awayTeam) {
      predStored = predictionsDb.findPredictionByTeams(stored.homeTeam, stored.awayTeam, stored.matchDate);
    }

    if (predStored && predStored.prediction) {
      stored.prediction = predStored.prediction;
      stored.markets = stored.markets?.length ? stored.markets : predStored.markets;
      stored.mostLikelyOutcome = stored.mostLikelyOutcome || predStored.mostLikelyOutcome || predStored.prediction.mostLikelyOutcome;
      stored.homeStats = stored.homeStats || predStored.homeStats;
      stored.awayStats = stored.awayStats || predStored.awayStats;
      stored.measurements = stored.measurements || predStored.measurements;
      stored.h2hMatches = stored.h2hMatches?.length ? stored.h2hMatches : predStored.h2hMatches;
      if ((!stored.marketOdds || stored.marketOdds.provider !== 'MELBET') && predStored.marketOdds?.provider === 'MELBET') {
        stored.marketOdds = predStored.marketOdds;
      }
    }
  }

  const fixtureCompCtx = {
    div: stored.league,
    leagueName: stored.leagueName,
    stage: stored.stage,
  };

  // Hydrate initial H2H from stored prediction/fixture + SQLite measurements cache + team stats/h2hMatches
  const dbCachedH2H = db.getPredictionMeasurement(fixtureId, stored.homeTeam, stored.awayTeam, fixtureCompCtx);
  const statsFormH2H: HeadToHeadMeasurement | null =
    stored.homeStats?.recentMatches?.length ||
    stored.awayStats?.recentMatches?.length ||
    stored.h2hMatches?.length
      ? {
          matchesCount: stored.h2hMatches?.length || 0,
          homeWins: 0,
          draws: 0,
          awayWins: 0,
          homeGoalsAvg: 0,
          awayGoalsAvg: 0,
          h2hMultiplierHome: 1.0,
          h2hMultiplierAway: 1.0,
          recentH2H: stored.h2hMatches || [],
          homeClub: stored.homeTeam,
          awayClub: stored.awayTeam,
          homeRecentMatches: stored.homeStats?.recentMatches || [],
          awayRecentMatches: stored.awayStats?.recentMatches || [],
          parserVersion: H2H_PARSER_VERSION,
        }
      : null;

  const storedH2HCandidate = mergeH2HMeasurements(
    stored.measurements?.h2h,
    stored.prediction?.measurements?.h2h,
    stored.homeTeam,
    stored.awayTeam
  );
  const withDbCache = mergeH2HMeasurements(
    dbCachedH2H,
    storedH2HCandidate,
    stored.homeTeam,
    stored.awayTeam
  );
  const existingH2H = mergeH2HMeasurements(
    withDbCache,
    statsFormH2H,
    stored.homeTeam,
    stored.awayTeam
  );

  const hasFullTeamForm = Boolean(
    existingH2H &&
      isPopulatedH2HMeasurement(existingH2H) &&
      (existingH2H.homeRecentMatches?.length ?? 0) >= 10 &&
      (existingH2H.awayRecentMatches?.length ?? 0) >= 10 &&
      (existingH2H.recentH2H?.length ?? 0) > 0
  );

  if (stored.marketOdds && stored.marketOdds.provider !== 'MELBET') {
    stored.marketOdds = undefined;
  }
  if (!stored.marketOdds) {
    const cachedOdds = db.getMatchOddsCache(cleanId);
    if (cachedOdds && cachedOdds.provider === 'MELBET') {
      stored.marketOdds = cachedOdds;
    }
  }

  const statusUpperInitial = String(stored.status || 'SCHEDULED').toUpperCase();
  const isUnstartedMatch =
    statusUpperInitial !== 'FINISHED' &&
    statusUpperInitial !== 'FT' &&
    statusUpperInitial !== 'AET' &&
    statusUpperInitial !== 'AP' &&
    statusUpperInitial !== 'LIVE' &&
    statusUpperInitial !== 'POSTPONED' &&
    statusUpperInitial !== 'CANCELLED' &&
    statusUpperInitial !== 'CANCELED' &&
    !isMatchStarted(stored);

  const needsH2HTask = !hasFullTeamForm;
  const needsOddsTask = !stored.marketOdds && isUnstartedMatch && isScrapingEnabled();
  const hasMissingOrVenue = (stored.information || []).some((i) =>
    /missing|injury|referee|venue/i.test(i.category || '')
  );
  const needsTacticalTask = !hasMissingOrVenue && isUnstartedMatch && isScrapingEnabled();

  const h2hPromise = needsH2HTask
    ? withTimeoutFallback(
        (async () => {
          let h2hData: HeadToHeadMeasurement | null = null;
          try {
            h2hData = await flashscoreScraperService.getMatchHeadToHead(
              fixtureId,
              stored!.homeTeam,
              stored!.awayTeam,
              fixtureCompCtx
            );
          } catch {
            h2hData = null;
          }
          if (
            !isPopulatedH2HMeasurement(h2hData) ||
            (h2hData?.homeRecentMatches?.length ?? 0) < 10 ||
            (h2hData?.awayRecentMatches?.length ?? 0) < 10 ||
            (h2hData?.recentH2H?.length ?? 0) === 0
          ) {
            const onDemand = await OnDemandParser.getParsedH2H(
              fixtureId,
              stored!.homeTeam,
              stored!.awayTeam,
              fixtureCompCtx
            );
            h2hData = mergeH2HMeasurements(h2hData, onDemand, stored!.homeTeam, stored!.awayTeam);
          }
          return mergeH2HMeasurements(h2hData, existingH2H, stored!.homeTeam, stored!.awayTeam);
        })(),
        9000,
        existingH2H || null
      )
    : Promise.resolve(existingH2H || null);

  const oddsPromise = needsOddsTask
    ? withTimeoutFallback(
        melbetOddsService
          .fetchMatchOdds(cleanId, {
            homeTeam: stored.homeTeam,
            awayTeam: stored.awayTeam,
            matchDate: stored.matchDate,
            kickOffTime: stored.kickOffTime,
            timestamp: stored.timestamp,
            leagueName: stored.leagueName || stored.league,
            status: stored.status,
            forceRefresh: true,
          })
          .catch(() => null),
        6500,
        null
      )
    : Promise.resolve(null);

  const tacticalPromise = needsTacticalTask
    ? withTimeoutFallback(
        flashscoreScraperService
          .getMatchTacticalSummary(fixtureId, stored.homeTeam, stored.awayTeam)
          .catch(() => null),
        5500,
        null
      )
    : Promise.resolve(null);

  const [resolvedH2H, fetchedOdds, summary] = await Promise.all([
    h2hPromise,
    oddsPromise,
    tacticalPromise,
  ]);

  if (isPopulatedH2HMeasurement(resolvedH2H)) {
    stored.measurements = {
      ...(stored.measurements || {}),
      h2h: resolvedH2H!,
    };
    if (stored.prediction) {
      stored.prediction = {
        ...stored.prediction,
        measurements: {
          ...(stored.prediction.measurements || {}),
          h2h: resolvedH2H!,
        },
      };
    }
    stored.h2hMatches =
      resolvedH2H!.recentH2H && resolvedH2H!.recentH2H.length > 0
        ? resolvedH2H!.recentH2H
        : stored.h2hMatches || [];
  }

  if (fetchedOdds) {
    stored.marketOdds = fetchedOdds;
  }

  let scrapedHomeMissing = 0;
  let scrapedAwayMissing = 0;
  let tacticalSummaryAdded = false;

  if (summary) {
    scrapedHomeMissing = summary.homeMissingCount || 0;
    scrapedAwayMissing = summary.awayMissingCount || 0;
    if (summary.information.length > 0) {
      const existingKeys = new Set(
        (stored.information || []).map((x) => `${x.category}::${x.value}`)
      );
      const freshItems = summary.information.filter(
        (x) => !existingKeys.has(`${x.category}::${x.value}`)
      );
      if (freshItems.length > 0) {
        stored.information = [...(stored.information || []), ...freshItems];
        tacticalSummaryAdded = true;
      }
    }
  }

  if (!stored.information || stored.information.length === 0) {
    stored.information = [
      { category: 'Match Date', value: stored.matchDate },
      { category: 'Competition', value: stored.leagueName || stored.league || 'League' },
      {
        category: 'Status',
        value:
          stored.status === 'FINISHED'
            ? 'Full Time'
            : stored.status === 'LIVE'
            ? 'Live'
            : 'Scheduled',
      },
      ...(stored.score
        ? [{ category: 'Result', value: `${stored.score.home} - ${stored.score.away}` }]
        : []),
    ];
  }

  if (stored.measurements?.h2h?.homeRecentMatches?.length) {
    if (!stored.homeStats) {
      stored.homeStats = buildFallbackTeamStats(
        stored.homeTeam,
        stored.measurements.h2h.homeRecentMatches
      );
    } else if (
      !stored.homeStats.recentMatches?.length ||
      stored.measurements.h2h.homeRecentMatches.length >= stored.homeStats.recentMatches.length
    ) {
      stored.homeStats = {
        ...stored.homeStats,
        recentMatches: stored.measurements.h2h.homeRecentMatches,
      };
    }
  }

  if (stored.measurements?.h2h?.awayRecentMatches?.length) {
    if (!stored.awayStats) {
      stored.awayStats = buildFallbackTeamStats(
        stored.awayTeam,
        stored.measurements.h2h.awayRecentMatches
      );
    } else if (
      !stored.awayStats.recentMatches?.length ||
      stored.measurements.h2h.awayRecentMatches.length >= stored.awayStats.recentMatches.length
    ) {
      stored.awayStats = {
        ...stored.awayStats,
        recentMatches: stored.measurements.h2h.awayRecentMatches,
      };
    }
  }

  // Re-run or initialize the unified Poisson engine strictly on unstarted fixtures when:
  // 1) No prediction existed yet and on-demand hydration brings data availability >= 70%, OR
  // 2) Newly fetched Melbet odds upgrade a match without Melbet anchoring, OR
  // 3) Live Melbet line steam updated since the stored prediction's odds snapshot, OR
  // 4) Newly fetched missing-player tactical absences have not yet been reflected in tacticalNotes, OR
  // 5) On-demand H2H hydration materially improved recent/H2H sample depth over the stored snapshot.
  const prevHomeRecentLen = existingH2H?.homeRecentMatches?.length ?? 0;
  const prevAwayRecentLen = existingH2H?.awayRecentMatches?.length ?? 0;
  const nextHomeRecentLen = stored.measurements?.h2h?.homeRecentMatches?.length ?? 0;
  const nextAwayRecentLen = stored.measurements?.h2h?.awayRecentMatches?.length ?? 0;
  const upgradedH2HDepth = Boolean(
    isUnstartedMatch &&
      stored.prediction &&
      resolvedH2H &&
      isPopulatedH2HMeasurement(resolvedH2H) &&
      ((nextHomeRecentLen >= prevHomeRecentLen + 3 && prevHomeRecentLen < 6) ||
        (nextAwayRecentLen >= prevAwayRecentLen + 3 && prevAwayRecentLen < 6) ||
        ((resolvedH2H.matchesCount || 0) > 0 && (existingH2H?.matchesCount || 0) === 0))
  );
  const needsInitialPredict = Boolean(isUnstartedMatch && !stored.prediction);
  const needsMelbetRepredict = Boolean(
    isUnstartedMatch &&
      stored.prediction &&
      stored.marketOdds?.provider === 'MELBET' &&
      (stored.prediction?.marketOdds?.provider !== 'MELBET' ||
        (stored.marketOdds.oddsUpdatedAt &&
          stored.prediction?.marketOdds?.oddsUpdatedAt !== stored.marketOdds.oddsUpdatedAt &&
          (Math.abs(stored.marketOdds.steamDeltaHome ?? 0) >= 0.02 ||
            Math.abs(stored.marketOdds.steamDeltaOver25 ?? 0) >= 0.02)))
  );
  const existingNotesHaveMissing = Boolean(
    stored.prediction?.tacticalContext?.tacticalNotes?.some((n) =>
      /missing|absence/i.test(n)
    )
  );
  const needsTacticalRepredict = Boolean(
    isUnstartedMatch &&
      stored.prediction &&
      (scrapedHomeMissing > 0 || scrapedAwayMissing > 0) &&
      !existingNotesHaveMissing
  );

  if (needsInitialPredict || needsMelbetRepredict || needsTacticalRepredict || upgradedH2HDepth) {
    try {
      const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
      const allMatches = ServerEngine.getUnifiedHistoricalUniverse();
      const availability = ServerEngine.calculateDataAvailability(
        stored,
        allMatches,
        stored.measurements?.h2h || null,
        { quiet: true }
      );
      const shouldPredict = !needsInitialPredict || availability.isEligible;

      if (shouldPredict) {
        const repredicted = ServerEngine.predictFixtureUnified(
          stored,
          allMatches,
          settings,
          stored.measurements?.h2h || null,
          {
            information: stored.information,
            stage: stored.stage,
            ...(scrapedHomeMissing > 0 ? { homeMissingCount: scrapedHomeMissing } : {}),
            ...(scrapedAwayMissing > 0 ? { awayMissingCount: scrapedAwayMissing } : {}),
          }
        );
        if (repredicted.prediction) {
          repredicted.marketOdds = stored.marketOdds;
          repredicted.prediction.marketOdds = stored.marketOdds;
          repredicted.markets = (repredicted.markets || []).filter((m) => !isDisallowedMarketKey(m.key));
          stored = {
            ...stored,
            ...repredicted,
            completenessScore: availability.score,
            missingPillars: availability.missingFields,
          };
          try {
            db.saveUpcomingFixturesSync([stored]);
            predictionsDb.savePredictionsSync([stored], { quiet: true });
          } catch {
            // Non-fatal persistence safeguard
          }
        }
      }
    } catch (repredErr: any) {
      loggerService.addLog({
        level: 'WARN',
        category: 'ENGINE',
        source: 'MatchDetail',
        message: `Melbet/Tactical prediction calibration fallback for ${stored.homeTeam} vs ${stored.awayTeam}: ${repredErr?.message || repredErr}`,
      });
    }
  } else if (tacticalSummaryAdded) {
    try {
      db.saveUpcomingFixturesSync([stored]);
    } catch {
      // Non-fatal persistence safeguard
    }
  }

  // Ensure comprehensive markets (including 1X2, Over/Under >= 1.5, Combos) and EV edges are populated without any 0.5 markets
  if (stored.prediction) {
    const has1x2Markets = Array.isArray(stored.markets) && stored.markets.some((m) => m.key === 'HOME_WIN');
    const hasComprehensiveMarkets = Array.isArray(stored.markets) && stored.markets.some((m) => m.key === 'COMBO_1X_BTTS');
    const hasOverUnderMarkets = Array.isArray(stored.markets) && stored.markets.some((m) => m.key === 'OVER_25');
    const hasDisallowedMarket =
      (Array.isArray(stored.markets) && stored.markets.some((m) => isDisallowedMarketKey(m.key))) ||
      isDisallowedMarketKey(stored.prediction.mostLikelyOutcome?.marketKey) ||
      isDisallowedMarketKey(stored.prediction.bestValueBet?.key);
    const needsEvPopulation = Boolean(
      stored.marketOdds &&
        stored.markets &&
        (!stored.markets.some((m) => m.marketOdds !== undefined) ||
          (stored.marketOdds.provider === 'MELBET' &&
            stored.prediction?.marketOdds?.provider !== 'MELBET'))
    );
    const violatesMinOddsFloor = hasMinOddsFloorViolation({
      mostLikelyOutcome: stored.prediction.mostLikelyOutcome || stored.mostLikelyOutcome,
      bestValueBet: stored.prediction.bestValueBet,
      markets: stored.markets,
      oddsRef: stored.marketOdds || stored.prediction.marketOdds,
    });

    if (stored.prediction && !stored.prediction.leagueRuleContext) {
      const dbRule = isSqliteEnabled() ? db.getLeagueRule(stored.league, stored.leagueName) : null;
      stored.prediction = {
        ...stored.prediction,
        leagueRuleContext: dbRule
          ? toLeagueRuleContext(dbRule)
          : resolveTierRuleFallback(stored.league, stored.leagueName, stored.stage),
      };
    }

    if (!has1x2Markets || !hasComprehensiveMarkets || !hasOverUnderMarkets || hasDisallowedMarket || needsEvPopulation || violatesMinOddsFloor) {
      const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
      const updatedPrediction = {
        ...stored.prediction,
        marketOdds: stored.marketOdds || stored.prediction.marketOdds,
      };
      const effectiveMinDepth = inferEffectiveMinDepthFromPrediction(
        updatedPrediction,
        stored.mostLikelyOutcome
      );
      const recalc = ApexEngine.calculateMarkets(
        updatedPrediction,
        settings,
        stored.homeTeam,
        stored.awayTeam,
        stored.marketOdds,
        {
          effectiveMinDepth,
          leagueRule: updatedPrediction.leagueRuleContext,
        }
      );
      stored.prediction = {
        ...updatedPrediction,
        mostLikelyOutcome: recalc.mostLikelyOutcome,
        bestValueBet: recalc.bestValueBet,
      };
      stored.markets = recalc.markets.filter((m) => !isDisallowedMarketKey(m.key));
      stored.mostLikelyOutcome = recalc.mostLikelyOutcome;
      if (violatesMinOddsFloor && isUnstartedMatch) {
        try {
          db.saveUpcomingFixturesSync([stored]);
          predictionsDb.savePredictionsSync([stored], { quiet: true });
        } catch {
          // Non-fatal persistence safeguard
        }
      }
    } else if (Array.isArray(stored.markets)) {
      stored.markets = stored.markets.filter((m) => !isDisallowedMarketKey(m.key));
      if (stored.prediction.mostLikelyOutcome?.convictionTier === 'SKIP') {
        stored.prediction.bestValueBet = undefined;
      }
    }
  }

  loggerService.addLog({
    level: 'INFO',
    category: 'DATA_FETCH',
    source: 'MatchDetail',
    message: `Retrieved authoritative DB record for match detail: ${stored.homeTeam} vs ${stored.awayTeam}`,
  });

  return {
    ...stored,
    h2hMatches: stored.measurements?.h2h?.recentH2H || stored.h2hMatches || [],
  };
}
