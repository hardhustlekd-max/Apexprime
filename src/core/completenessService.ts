import { db } from './db.js';
import { isSqliteEnabled } from './sqliteClient.js';
import { isMatchStarted } from './dateUtils.js';
import { getTeamHistoricalMatches, isPopulatedH2HMeasurement } from './feedParser.js';
import { isHardExcludedMatch, isUnpredictableLeague } from './leagueMapper.js';
import { getLeaguePopularityScore } from './leaguePriority.js';
import { ServerEngine } from './serverEngine.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import {
  cleanFixtureId,
  DataCompletenessReport,
  Fixture,
  HeadToHeadMeasurement,
  LeagueStandingTable,
  MelbetNameVariantPair,
} from './types.js';
import {
  isFixtureGatedOutBySnapshot,
  isMelbetAvailabilitySnapshotFresh,
  MELBET_AVAILABILITY_SETTING_KEY,
  MelbetAvailabilitySnapshot,
} from '../services/melbetAvailability.js';

export interface MissingLeagueImpact {
  leagueCode: string;
  leagueName: string;
  upcomingCount: number;
  below70Count: number;
  below90Count: number;
  missingArchive: boolean;
  missingStandings: boolean;
  flashscoreUrl?: string;
}

export interface DetailedCompletenessSummary {
  report: DataCompletenessReport;
  topMissingLeagues: MissingLeagueImpact[];
}

function createEmptyReport(): DataCompletenessReport {
  return {
    evaluatedAt: new Date().toISOString(),
    totalUpcoming: 0,
    eligible70PlusCount: 0,
    eligible70PlusPct: 0,
    highData90PlusCount: 0,
    highData90PlusPct: 0,
    avgCompletenessPct: 0,
    pillars: {
      metadataPct: 0,
      homeDepth6PlusPct: 0,
      awayDepth6PlusPct: 0,
      homeDepth2PlusPct: 0,
      awayDepth2PlusPct: 0,
      leagueBaselinePct: 0,
      contextPct: 0,
      melbetOddsPct: 0,
      h2hPct: 0,
      standingsPct: 0,
      shotsCoveragePct: 0,
    },
  };
}

export class CompletenessService {
  private cachedDetailed: DetailedCompletenessSummary | null = null;
  private cachedAtMs = 0;
  private readonly CACHE_TTL_MS = 60_000;

  public invalidateCache(): void {
    this.cachedDetailed = null;
    this.cachedAtMs = 0;
  }

  public getCachedOrComputeSummary(maxAgeMs = this.CACHE_TTL_MS): DetailedCompletenessSummary {
    if (!isSqliteEnabled()) {
      return { report: createEmptyReport(), topMissingLeagues: [] };
    }
    if (this.cachedDetailed && Date.now() - this.cachedAtMs < maxAgeMs) {
      return this.cachedDetailed;
    }
    return this.evaluateFleetCompleteness({ persist: false, quiet: true });
  }

  public evaluateFleetCompleteness(options?: {
    persist?: boolean;
    quiet?: boolean;
  }): DetailedCompletenessSummary {
    if (!isSqliteEnabled()) {
      return { report: createEmptyReport(), topMissingLeagues: [] };
    }

    const rawUpcoming = db.getUpcomingFixtures({
      skipSort: true,
      skipPredictionBlobs: true,
      limit: 12000,
    });

    // Fix 5 (coverage 745/1495): un-predictable leagues (friendlies,
    // youth, 3rd divisions) are excluded from the prediction denominator
    // — they stay listed in the fixtures list, they just don't count as
    // "upcoming matches to predict". Counted separately so the report can
    // show how many rows were excluded and why.
    let unpredictableExcludedCount = 0;
    const unstarted = rawUpcoming.filter((f) => {
      if (!f?.id) return false;
      const statusUp = String(f.status || 'SCHEDULED').toUpperCase();
      if (['LIVE', 'FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED'].includes(statusUp)) {
        return false;
      }
      if (isMatchStarted(f)) return false;
      if (isHardExcludedMatch(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
        return false;
      }
      if (isUnpredictableLeague(f.league, f.leagueName, f.stage)) {
        unpredictableExcludedCount++;
        return false;
      }
      return true;
    });

    if (unstarted.length === 0) {
      const emptySummary: DetailedCompletenessSummary = {
        report: createEmptyReport(),
        topMissingLeagues: [],
      };
      this.cachedDetailed = emptySummary;
      this.cachedAtMs = Date.now();
      return emptySummary;
    }

    const allMatches = ServerEngine.getUnifiedHistoricalUniverse();
    const allStandingsTables = db.getAllLeagueStandingsTables();
    const standingsLookup = ServerEngine.buildStandingsLookup(allStandingsTables);
    const registryList = db.getLeagueRegistryAll();
    const registryByCode = new Map(registryList.map((r) => [r.leagueCode.toLowerCase(), r]));
    const histCountByLeague = db.getLeagueRegistryMatchCountMap();

    // Melbet availability funnel (from the last Full Data Sync snapshot):
    // how many of the listed upcoming fixtures are on Melbet vs not.
    // No fresh snapshot means the counts stay unset.
    let melbetAvailableCount: number | undefined;
    let melbetNotAvailableCount: number | undefined;
    let melbetAvailabilityFallback: boolean | undefined;
    const availabilitySnapshot = db.getAppSettingJson<MelbetAvailabilitySnapshot>(
      MELBET_AVAILABILITY_SETTING_KEY
    );
    if (isMelbetAvailabilitySnapshotFresh(availabilitySnapshot) && availabilitySnapshot) {
      melbetAvailabilityFallback = availabilitySnapshot.fallbackUsed;
      melbetNotAvailableCount = 0;
      for (const f of unstarted) {
        if (isFixtureGatedOutBySnapshot(f, availabilitySnapshot)) melbetNotAvailableCount++;
      }
      melbetAvailableCount = unstarted.length - melbetNotAvailableCount;
    }

    const leagueCountCache = new Map<string, number>();
    const fixtureStandingsCache = new Map<string, LeagueStandingTable | null>();

    // Fix 3 (coverage 745/1495) — the true funnel: on Melbet. A fixture
    // is Melbet-available when a fresh snapshot does not gate it out;
    // without a fresh snapshot the count is unknown (unset). The 70%
    // gate is gone (2026-12-31), so the funnel no longer intersects
    // with eligibility — Melbet-available IS the predicted set.
    const snapshotFreshForFunnel =
      Boolean(availabilitySnapshot) && isMelbetAvailabilitySnapshotFresh(availabilitySnapshot);
    let eligibleAndMelbetAvailableCount = 0;
    const melbetMissReasons: Record<string, number> = {};
    let melbetNameVariantPairs: MelbetNameVariantPair[] | undefined;
    if (snapshotFreshForFunnel && availabilitySnapshot?.missReasons) {
      const unstartedIds = new Set(unstarted.map((f) => f.id));
      for (const [fid, reason] of Object.entries(availabilitySnapshot.missReasons)) {
        if (unstartedIds.has(fid)) {
          melbetMissReasons[reason] = (melbetMissReasons[reason] || 0) + 1;
        }
      }
      if (availabilitySnapshot.nameVariantPairs) {
        melbetNameVariantPairs = availabilitySnapshot.nameVariantPairs.filter((p) =>
          unstartedIds.has(p.fsId)
        );
      }
    }

    let eligible70PlusCount = 0;
    let highData90PlusCount = 0;
    let scoreSum = 0;

    let metadataCount = 0;
    let homeDepth6PlusCount = 0;
    let awayDepth6PlusCount = 0;
    let homeDepth2PlusCount = 0;
    let awayDepth2PlusCount = 0;
    let leagueBaselineCount = 0;
    let contextCount = 0;
    let melbetOddsCount = 0;
    let h2hCount = 0;
    let standingsCount = 0;
    let shotsCoveredFixtures = 0;

    const dbUpdates: Array<{
      id: string;
      flashscoreId?: string;
      leagueUrl?: string;
      completenessScore?: number;
      missingPillars?: string[];
    }> = [];

    const leagueImpactMap = new Map<string, MissingLeagueImpact>();
    const ninetyDaysAgoStr = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);

    const CHUNK_SIZE = 150;
    for (let cStart = 0; cStart < unstarted.length; cStart += CHUNK_SIZE) {
      const chunk = unstarted.slice(cStart, cStart + CHUNK_SIZE);
      const chunkIds: string[] = [];
      const resolvedFsIds = new Array<string | undefined>(chunk.length);
      for (let idx = 0; idx < chunk.length; idx++) {
        const f = chunk[idx];
        const fsId =
          f.flashscoreId ||
          flashscoreScraperService.resolveFlashscoreMatchId(f.id, f.homeTeam, f.awayTeam, f.matchDate) ||
          undefined;
        resolvedFsIds[idx] = fsId;
        chunkIds.push(f.id);
        if (fsId) chunkIds.push(fsId);
      }

      const cachedH2HMap = db.getBatchPredictionMeasurements(chunkIds);
      const cachedOddsMap = db.getBatchMatchOddsCache(chunkIds);

      for (let idx = 0; idx < chunk.length; idx++) {
        const f = chunk[idx];
        const cleanId = cleanFixtureId(f.id);
        const fsId = resolvedFsIds[idx];

        const regEntry = f.league ? registryByCode.get(f.league.toLowerCase().trim()) : undefined;
        const resolvedLeagueUrl = f.leagueUrl || regEntry?.flashscoreUrl;

        const cachedOdds =
          cachedOddsMap.get(cleanId) ||
          cachedOddsMap.get(f.id) ||
          (f.marketOdds?.provider === 'MELBET' ? f.marketOdds : undefined);
        const cachedH2H: HeadToHeadMeasurement | null =
          cachedH2HMap.get(cleanId) ||
          cachedH2HMap.get(f.id) ||
          (fsId ? cachedH2HMap.get(fsId) : undefined) ||
          null;

        const fEval: Fixture = {
          ...f,
          leagueUrl: resolvedLeagueUrl,
          marketOdds: cachedOdds,
        };

        const standingsKey = `${fEval.league || ''}::${fEval.leagueUrl || ''}::${fEval.homeTeam}::${fEval.awayTeam}`;
        let fixtureStandings = fixtureStandingsCache.get(standingsKey);
        if (fixtureStandings === undefined) {
          fixtureStandings = ServerEngine.resolveStandingsForFixture(fEval, standingsLookup);
          if (fixtureStandingsCache.size > 250) {
            fixtureStandingsCache.clear();
          }
          fixtureStandingsCache.set(standingsKey, fixtureStandings);
        }

        const availability = ServerEngine.calculateDataAvailability(
          fEval,
          allMatches,
          cachedH2H,
          {
            leagueCountCache,
            standingsTable: fixtureStandings,
            quiet: true,
          }
        );

      const missing = new Set(availability.missingFields);
      const hasMeta =
        !missing.has('homeTeam_info_unavailable') &&
        !missing.has('awayTeam_info_unavailable') &&
        !missing.has('matchDate') &&
        !missing.has('league');
      if (hasMeta) metadataCount++;

      const homeHistMatches = getTeamHistoricalMatches(fEval.homeTeam, allMatches);
      const awayHistMatches = getTeamHistoricalMatches(fEval.awayTeam, allMatches);
      const standingsHasHome = Boolean(
        fixtureStandings?.table?.some((r) => r.played > 0 && r.teamName.toLowerCase() === fEval.homeTeam.toLowerCase())
      );
      const homeDepthApprox = Math.max(
        homeHistMatches.length,
        cachedH2H?.homeRecentMatches?.length || 0,
        standingsHasHome ? 6 : 0
      );
      const awayDepthApprox = Math.max(
        awayHistMatches.length,
        cachedH2H?.awayRecentMatches?.length || 0,
        fixtureStandings ? 1 : 0
      );

      if (!missing.has('home_historical_depth')) {
        homeDepth2PlusCount++;
        if (homeDepthApprox >= 6) homeDepth6PlusCount++;
      }
      if (!missing.has('away_historical_depth')) {
        awayDepth2PlusCount++;
        if (awayDepthApprox >= 6) awayDepth6PlusCount++;
      }

      const hasLeagueBaseline = !missing.has('league_scoring_baselines');
      if (hasLeagueBaseline) leagueBaselineCount++;

      const hasContext = !missing.has('market_or_h2h_context');
      if (hasContext) contextCount++;

      const hasMelbetOdds = Boolean(cachedOdds?.provider === 'MELBET');
      if (hasMelbetOdds) melbetOddsCount++;
      else missing.add('melbet_odds');

      const hasH2H = Boolean(cachedH2H && isPopulatedH2HMeasurement(cachedH2H) && cachedH2H.matchesCount > 0);
      if (hasH2H) h2hCount++;
      else missing.add('h2h_history');

      const hasStandings = Boolean(fixtureStandings && fixtureStandings.table?.some((r) => r.played > 0));
      if (hasStandings) standingsCount++;
      else missing.add('standings');

      if (!fsId) missing.add('flashscore_alignment');

      const hasHomeShots = homeHistMatches.some(
        (m) => m.matchDate >= ninetyDaysAgoStr && (m.hs !== undefined || m.hst !== undefined)
      );
      const hasAwayShots = awayHistMatches.some(
        (m) => m.matchDate >= ninetyDaysAgoStr && (m.hs !== undefined || m.hst !== undefined)
      );
      if (hasHomeShots || hasAwayShots) shotsCoveredFixtures++;

      scoreSum += availability.score;
      // 70% gate removed (2026-12-31): this is a score band for
      // reporting only — scoring >= 0.70 no longer gates prediction.
      if (availability.isEligible) eligible70PlusCount++;
      if (availability.score >= 0.9) highData90PlusCount++;
      // Fix 3 — on Melbet (the true "should be predicted" set, now
      // that the 70% gate is gone: every Melbet-available fixture gets
      // a prediction). The 70% half of the old intersection is gone.
      if (
        snapshotFreshForFunnel &&
        !isFixtureGatedOutBySnapshot(f, availabilitySnapshot)
      ) {
        eligibleAndMelbetAvailableCount++;
      }

      const missingList = Array.from(missing);
      if (options?.persist !== false) {
        dbUpdates.push({
          id: f.id,
          flashscoreId: fsId,
          leagueUrl: resolvedLeagueUrl,
          completenessScore: availability.score,
          missingPillars: missingList,
        });
      }

      const lCode = (f.league || 'unknown').toLowerCase().trim();
      const lHistCount = histCountByLeague.get(lCode) || 0;
      const existingImpact = leagueImpactMap.get(lCode);
      if (existingImpact) {
        existingImpact.upcomingCount++;
        if (!availability.isEligible) existingImpact.below70Count++;
        if (availability.score < 0.9) existingImpact.below90Count++;
        if (!existingImpact.flashscoreUrl && resolvedLeagueUrl) {
          existingImpact.flashscoreUrl = resolvedLeagueUrl;
        }
          } else {
            leagueImpactMap.set(lCode, {
              leagueCode: lCode,
              leagueName: f.leagueName || regEntry?.leagueName || f.league || lCode,
              upcomingCount: 1,
              below70Count: availability.isEligible ? 0 : 1,
              below90Count: availability.score < 0.9 ? 1 : 0,
              missingArchive: lHistCount < 25,
              missingStandings: !hasStandings,
              flashscoreUrl: resolvedLeagueUrl,
            });
          }
      }

      cachedH2HMap.clear();
      cachedOddsMap.clear();
    }

    if (options?.persist !== false && dbUpdates.length > 0) {
      db.updateUpcomingFixturesAlignmentAndCompletenessBatch(dbUpdates);
    }

    const n = unstarted.length;
    const pct = (count: number) => Number(((count / n) * 100).toFixed(1));

    const report: DataCompletenessReport = {
      evaluatedAt: new Date().toISOString(),
      totalUpcoming: n,
      eligible70PlusCount,
      eligible70PlusPct: pct(eligible70PlusCount),
      highData90PlusCount,
      highData90PlusPct: pct(highData90PlusCount),
      avgCompletenessPct: Number(((scoreSum / n) * 100).toFixed(1)),
      ...(melbetAvailableCount !== undefined
        ? { melbetAvailableCount, melbetNotAvailableCount, melbetAvailabilityFallback }
        : {}),
      ...(snapshotFreshForFunnel
        ? {
            eligibleAndMelbetAvailableCount,
            eligibleAndMelbetAvailablePct: pct(eligibleAndMelbetAvailableCount),
            melbetMissReasons,
            ...(melbetNameVariantPairs ? { melbetNameVariantPairs } : {}),
          }
        : {}),
      unpredictableExcludedCount,
      pillars: {
        metadataPct: pct(metadataCount),
        homeDepth6PlusPct: pct(homeDepth6PlusCount),
        awayDepth6PlusPct: pct(awayDepth6PlusCount),
        homeDepth2PlusPct: pct(homeDepth2PlusCount),
        awayDepth2PlusPct: pct(awayDepth2PlusCount),
        leagueBaselinePct: pct(leagueBaselineCount),
        contextPct: pct(contextCount),
        melbetOddsPct: pct(melbetOddsCount),
        h2hPct: pct(h2hCount),
        standingsPct: pct(standingsCount),
        shotsCoveragePct: pct(shotsCoveredFixtures),
      },
    };

    const topMissingLeagues = Array.from(leagueImpactMap.values())
      .filter((l) => l.below70Count > 0 || l.below90Count > 0 || l.missingArchive || l.missingStandings)
      .sort((a, b) => {
        if (a.below70Count !== b.below70Count) return b.below70Count - a.below70Count;
        if (a.below90Count !== b.below90Count) return b.below90Count - a.below90Count;
        const popA = getLeaguePopularityScore(a.leagueCode, a.leagueName);
        const popB = getLeaguePopularityScore(b.leagueCode, b.leagueName);
        if (popA !== popB) return popB - popA;
        return b.upcomingCount - a.upcomingCount;
      })
      .slice(0, 25);

    const summary: DetailedCompletenessSummary = { report, topMissingLeagues };
    this.cachedDetailed = summary;
    this.cachedAtMs = Date.now();
    return summary;
  }
}

export const completenessService = new CompletenessService();
