import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { cleanFixtureId, DEFAULT_ENGINE_SETTINGS, Fixture, TeamFormMatch, TeamStatsSummary } from '../core/types.js';
import { getRelativeDateStr, normalizeDateStr } from '../core/dateUtils.js';
import { convertHistoricalMatchToFixture, flashscoreScraperService } from './flashscoreScraperService.js';
import { melbetOddsService } from './melbetOddsService.js';
import { OnDemandParser } from '../core/onDemandParser.js';
import { ApexEngine } from '../core/poisson.js';
import { ServerEngine } from '../core/serverEngine.js';
import { isSimulationLeague } from '../core/leagueMapper.js';
import { isDisallowedMarketKey } from '../core/marketEvaluator.js';
import { resolveTierRuleFallback, toLeagueRuleContext } from '../core/leagueRules.js';
import { formatCompetitionLabel, isOutOfHomeLeagueCompetition } from '../core/competitionScope.js';
import { resolveTeamSide, teamMatchScore } from '../core/feedParser.js';
import { loggerService } from './loggerService.js';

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
    const predStored =
      predictionsDb.getPredictionById(fixtureId) || predictionsDb.getPredictionById(cleanId);
    if (predStored && predStored.prediction) {
      stored.prediction = predStored.prediction;
      stored.markets = predStored.markets;
      stored.homeStats = predStored.homeStats;
      stored.awayStats = predStored.awayStats;
      stored.measurements = predStored.measurements;
    }
  }

  // Ensure H2H & Team Form measurement is attached whenever recent form arrays are missing
  const existingH2H = stored.measurements?.h2h;
  const hasExistingTeamForm = Boolean(
    existingH2H &&
      ((existingH2H.homeRecentMatches && existingH2H.homeRecentMatches.length > 0) ||
        (existingH2H.awayRecentMatches && existingH2H.awayRecentMatches.length > 0))
  );
  if (!hasExistingTeamForm) {
    const h2hData = await flashscoreScraperService.getMatchHeadToHead(
      cleanId,
      stored.homeTeam,
      stored.awayTeam
    );
    if (
      h2hData &&
      (h2hData.matchesCount > 0 ||
        h2hData.homeRecentMatches?.length ||
        h2hData.awayRecentMatches?.length ||
        h2hData.recentH2H?.length)
    ) {
      stored.measurements = {
        ...(stored.measurements || {}),
        h2h: h2hData,
      };
      if (stored.prediction) {
        stored.prediction = {
          ...stored.prediction,
          measurements: {
            ...(stored.prediction.measurements || {}),
            h2h: h2hData,
          },
        };
      }
      stored.h2hMatches = h2hData.recentH2H || stored.h2hMatches || [];
    }
  }

  // Enrich team recent matches with historical SQLite records so both teams have full
  // domestic/home-league form available when meeting in cups, friendlies, or continental competitions.
  const isCrossLeagueMeeting = isOutOfHomeLeagueCompetition(
    stored.league,
    stored.leagueName,
    stored.stage,
    stored.leagueUrl
  );
  const currentH2H = stored.measurements?.h2h;
  const currentHomeRecent = currentH2H?.homeRecentMatches || stored.homeStats?.recentMatches || [];
  const currentAwayRecent = currentH2H?.awayRecentMatches || stored.awayStats?.recentMatches || [];

  if (isCrossLeagueMeeting || currentHomeRecent.length < 10 || currentAwayRecent.length < 10) {
    const fixtureDateNorm = normalizeDateStr(stored.matchDate);
    const mergeTeamHistoricalMatches = (
      teamName: string,
      existing: TeamFormMatch[]
    ): TeamFormMatch[] => {
      if (!teamName) return existing;
      const histRows = db.getTeamHistoricalMatches(teamName, 25);
      if (!histRows || histRows.length === 0) return existing;

      const merged: TeamFormMatch[] = [...existing];
      const toMs = (d: string) => {
        const parsed = Date.parse(normalizeDateStr(d));
        return Number.isFinite(parsed) ? parsed : 0;
      };

      for (const hm of histRows) {
        if (isSimulationLeague(hm.div, hm.leagueName, undefined, undefined, undefined, hm.homeTeam, hm.awayTeam)) {
          continue;
        }
        const hmDateNorm = normalizeDateStr(hm.matchDate);
        if (fixtureDateNorm && hmDateNorm && hmDateNorm >= fixtureDateNorm) {
          continue;
        }
        const side = resolveTeamSide(teamName, hm.homeTeam, hm.awayTeam);
        if (!side) continue;
        const isHome = side === 'HOME';
        const opponent = isHome ? hm.awayTeam : hm.homeTeam;
        const hmMs = toMs(hmDateNorm);

        const isDuplicate = merged.some((ex) => {
          const exNorm = normalizeDateStr(ex.date);
          const exMs = toMs(exNorm);
          const closeDate =
            exMs > 0 && hmMs > 0
              ? Math.abs(exMs - hmMs) <= 86_400_000 * 1.5
              : exNorm === hmDateNorm;
          return closeDate && teamMatchScore(ex.opponent, opponent) > 0;
        });
        if (isDuplicate) continue;

        const gf = isHome ? hm.fthg : hm.ftag;
        const ga = isHome ? hm.ftag : hm.fthg;
        const res: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf < ga ? 'L' : 'D';
        merged.push({
          date: hmDateNorm,
          opponent,
          isHome,
          goalsFor: gf,
          goalsAgainst: ga,
          result: res,
          competition: formatCompetitionLabel(hm.leagueName || hm.div) || hm.div,
          shotsFor: isHome ? hm.hs : hm.asShots,
          shotsAgainst: isHome ? hm.asShots : hm.hs,
          shotsOnTargetFor: isHome ? hm.hst : hm.ast,
          shotsOnTargetAgainst: isHome ? hm.ast : hm.hst,
        });
      }

      return merged
        .sort((a, b) => normalizeDateStr(b.date).localeCompare(normalizeDateStr(a.date)))
        .slice(0, 24);
    };

    const enrichedHomeRecent = mergeTeamHistoricalMatches(stored.homeTeam, currentHomeRecent);
    const enrichedAwayRecent = mergeTeamHistoricalMatches(stored.awayTeam, currentAwayRecent);

    if (
      enrichedHomeRecent.length > currentHomeRecent.length ||
      enrichedAwayRecent.length > currentAwayRecent.length
    ) {
      const nextH2H = {
        matchesCount: currentH2H?.matchesCount ?? 0,
        homeWins: currentH2H?.homeWins ?? 0,
        draws: currentH2H?.draws ?? 0,
        awayWins: currentH2H?.awayWins ?? 0,
        homeGoalsAvg: currentH2H?.homeGoalsAvg ?? 0,
        awayGoalsAvg: currentH2H?.awayGoalsAvg ?? 0,
        h2hMultiplierHome: currentH2H?.h2hMultiplierHome ?? 1.0,
        h2hMultiplierAway: currentH2H?.h2hMultiplierAway ?? 1.0,
        recentH2H: currentH2H?.recentH2H || stored.h2hMatches || [],
        ...currentH2H,
        homeClub: currentH2H?.homeClub || stored.homeTeam,
        awayClub: currentH2H?.awayClub || stored.awayTeam,
        homeRecentMatches: enrichedHomeRecent,
        awayRecentMatches: enrichedAwayRecent,
      };
      stored.measurements = {
        ...(stored.measurements || {}),
        h2h: nextH2H,
      };
      if (stored.prediction) {
        stored.prediction = {
          ...stored.prediction,
          measurements: {
            ...(stored.prediction.measurements || {}),
            h2h: nextH2H,
          },
        };
      }
    }
  }

  if (stored.marketOdds && stored.marketOdds.provider !== 'MELBET') {
    stored.marketOdds = undefined;
  }

  if (!stored.marketOdds) {
    const cachedOdds = db.getMatchOddsCache(cleanId);
    if (cachedOdds && cachedOdds.provider === 'MELBET') {
      stored.marketOdds = cachedOdds;
    } else if (stored.status !== 'FINISHED' && isScrapingEnabled()) {
      const fetchedOdds = await melbetOddsService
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
        .catch(() => null);
      if (fetchedOdds) {
        stored.marketOdds = fetchedOdds;
      }
    }
  }

  let scrapedHomeMissing = 0;
  let scrapedAwayMissing = 0;
  let tacticalSummaryAdded = false;

  if (stored.status !== 'FINISHED' && isScrapingEnabled()) {
    const hasMissingOrVenue = (stored.information || []).some((i) =>
      /missing|injury|referee|venue/i.test(i.category || '')
    );
    if (!hasMissingOrVenue) {
      const summary = await flashscoreScraperService
        .getMatchTacticalSummary(cleanId, stored.homeTeam, stored.awayTeam)
        .catch(() => null);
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

  if (!stored.homeStats && stored.measurements?.h2h?.homeRecentMatches?.length) {
    stored.homeStats = buildFallbackTeamStats(
      stored.homeTeam,
      stored.measurements.h2h.homeRecentMatches
    );
  }

  if (!stored.awayStats && stored.measurements?.h2h?.awayRecentMatches?.length) {
    stored.awayStats = buildFallbackTeamStats(
      stored.awayTeam,
      stored.measurements.h2h.awayRecentMatches
    );
  }

  // Re-run the unified Poisson engine when:
  // 1) Newly fetched Melbet odds upgrade a match without Melbet anchoring, OR
  // 2) Live Melbet line steam updated since the stored prediction's odds snapshot, OR
  // 3) Newly fetched missing-player tactical absences have not yet been reflected in tacticalNotes.
  const needsMelbetRepredict = Boolean(
    stored.prediction &&
      stored.status !== 'FINISHED' &&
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
    stored.prediction &&
      stored.status !== 'FINISHED' &&
      (scrapedHomeMissing > 0 || scrapedAwayMissing > 0) &&
      !existingNotesHaveMissing
  );

  if (needsMelbetRepredict || needsTacticalRepredict) {
    try {
      const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
      const allMatches = ServerEngine.getUnifiedHistoricalUniverse();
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
        };
        try {
          db.saveUpcomingFixturesSync([stored]);
          predictionsDb.savePredictionsSync([stored], { quiet: true });
        } catch {
          // Non-fatal persistence safeguard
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

    if (stored.prediction && !stored.prediction.leagueRuleContext) {
      const dbRule = isSqliteEnabled() ? db.getLeagueRule(stored.league, stored.leagueName) : null;
      stored.prediction = {
        ...stored.prediction,
        leagueRuleContext: dbRule
          ? toLeagueRuleContext(dbRule)
          : resolveTierRuleFallback(stored.league, stored.leagueName, stored.stage),
      };
    }

    if (!has1x2Markets || !hasComprehensiveMarkets || !hasOverUnderMarkets || hasDisallowedMarket || needsEvPopulation) {
      const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
      const updatedPrediction = {
        ...stored.prediction,
        marketOdds: stored.marketOdds || stored.prediction.marketOdds,
      };
      const recalc = ApexEngine.calculateMarkets(
        updatedPrediction,
        settings,
        stored.homeTeam,
        stored.awayTeam,
        stored.marketOdds
      );
      stored.prediction = {
        ...updatedPrediction,
        mostLikelyOutcome: recalc.mostLikelyOutcome,
        bestValueBet: recalc.bestValueBet,
      };
      stored.markets = recalc.markets.filter((m) => !isDisallowedMarketKey(m.key));
      stored.mostLikelyOutcome = recalc.mostLikelyOutcome;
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
