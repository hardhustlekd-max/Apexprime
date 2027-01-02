import { db } from './db.js';
import { predictionsDb } from './predictionsDb.js';
import { valueEdgeDb } from './valueEdgeDb.js';
import {
  cleanFixtureId,
  DEFAULT_ENGINE_SETTINGS,
  Fixture,
  EngineSettings,
  HistoricalMatch,
  HeadToHeadMeasurement,
  TeamFormMatch,
  LeagueStandingTable,
  LeagueRuleContext,
  LeagueRuleProfile,
  LeagueVolatilityRecord,
  ScrapedMarketOdds,
} from './types.js';
import { ApexEngine, StandingsStrengthIndex } from './poisson.js';
import {
  ODDS_STALE_AFTER_MINUTES,
  REPREDICT_NEAR_KICKOFF_MINUTES,
  REPREDICT_ODDS_MOVE_PCT,
} from './engineTuning.js';
import { loggerService } from '../services/loggerService.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import type { SyncCounters } from '../services/syncCounters.js';
import { getLeagueAliases, cleanStr, isSimulationLeague, isHardExcludedMatch, mapTournamentToLeagueCode, getMatchesForLeague, hasAnyMatchesForLeague } from './leagueMapper.js';
import { getRelativeDateStr, getCurrentSeason, getSeasonForDateStr, normalizeDateStr, normalizeTimeStr, parseDateMsNoon } from './dateUtils.js';
import {
  CompetitionContext,
  getTeamHistoricalMatches,
  teamMatchScore,
  isPopulatedH2HMeasurement,
  buildH2HProjectionKey,
  projectSingleH2HMeasurementToHistorical,
  diagnoseTeamHistoryMiss,
  TeamHistoryMissDiagnosis,
} from './feedParser.js';
import { checkpointSqliteWal, isSqliteEnabled, shrinkSqliteMemory, sqliteDb } from './sqliteClient.js';
import { isMemoryPressured, runtimeConstraints } from './runtimeProfile.js';
import {
  buildLeagueVolatilityLookup,
  computeLeagueVolatilities,
  LeagueVolatilityLookup,
  resolveLeagueVolatility,
} from './leagueVolatility.js';
import {
  buildLeagueRuleLookup,
  learnLeagueRules,
  LeagueRuleLookup,
  resolveLeagueRule,
} from './leagueRules.js';
import { CalibrationProfile, getActiveCalibrationProfile, setActiveCalibrationProfile } from './calibration.js';
import {
  recalibrateAndSaveLiveProfile,
  recalibrateAndSaveLiveProfileAsync,
  recalibrateOddsAnchoredLiveProfile,
  recalibrateOddsAnchoredLiveProfileAsync,
} from './backtestEngine.js';

interface StandingsLookupIndex {
  byUrl: Map<string, LeagueStandingTable>;
  byKey: Map<string, LeagueStandingTable[]>;
  allTables: LeagueStandingTable[];
}

export class ServerEngine {
  private static universeCache: { signature: string; matches: HistoricalMatch[]; builtAt: number } | null = null;
  private static singleFixtureIndexCache: {
    universeSig: string;
    builtAt: number;
    volatilityLookup: LeagueVolatilityLookup;
    standingsStrengthIndex: StandingsStrengthIndex;
    leagueRuleLookup: LeagueRuleLookup;
    eloByDateCache: Map<string, Map<string, number>>;
  } | null = null;
  private static lastMelbetOddsPurgeAt = 0;

  private static getHistoricalUniverseSignature(): string {
    if (!isSqliteEnabled()) return 'disabled';
    try {
      const histRow = sqliteDb
        .prepare("SELECT COUNT(*) as c, COALESCE(MAX(match_date), '') as m FROM historical_matches")
        .get() as { c?: number; m?: string } | undefined;
      const scrapRow = sqliteDb
        .prepare("SELECT COUNT(*) as c, COALESCE(MAX(match_date), '') as m FROM flashscore_scraped_matches WHERE UPPER(status) = 'FINISHED'")
        .get() as { c?: number; m?: string } | undefined;
      const h2hRow = sqliteDb
        .prepare("SELECT COUNT(*) as c, COALESCE(MAX(calculated_at), '') as m FROM prediction_measurements_cache")
        .get() as { c?: number; m?: string } | undefined;
      return `${histRow?.c || 0}:${histRow?.m || ''}|${scrapRow?.c || 0}:${scrapRow?.m || ''}|${h2hRow?.c || 0}:${h2hRow?.m || ''}`;
    } catch {
      return `err:${Date.now()}`;
    }
  }

  public static invalidateHistoricalUniverseCache(): void {
    this.universeCache = null;
    this.singleFixtureIndexCache = null;
  }

  private static getOrBuildSingleFixtureCaches(): {
    volatilityLookup: LeagueVolatilityLookup;
    standingsStrengthIndex: StandingsStrengthIndex;
    leagueRuleLookup: LeagueRuleLookup;
    eloByDateCache: Map<string, Map<string, number>>;
  } {
    const sig = this.getHistoricalUniverseSignature();
    const now = Date.now();
    if (
      this.singleFixtureIndexCache &&
      this.singleFixtureIndexCache.universeSig === sig &&
      // perf/free-tier: was 60s — rebuilding the Elo/standings/rule indexes every
      // minute is most of the per-request cost in low-memory mode. 5 minutes, still
      // guarded by the universe signature (any DB change invalidates it).
      now - this.singleFixtureIndexCache.builtAt < 5 * 60_000
    ) {
      return this.singleFixtureIndexCache;
    }
    const volRecords = isSqliteEnabled() ? db.getAllLeagueVolatilities() : [];
    const volatilityLookup = buildLeagueVolatilityLookup(volRecords);
    const standingsTables = isSqliteEnabled() ? db.getAllLeagueStandingsTables() : [];
    const standingsStrengthIndex = ApexEngine.buildStandingsStrengthIndex(standingsTables);
    const rules = isSqliteEnabled() ? db.getAllLeagueRules() : [];
    const leagueRuleLookup = buildLeagueRuleLookup(rules);
    this.singleFixtureIndexCache = {
      universeSig: sig,
      builtAt: now,
      volatilityLookup,
      standingsStrengthIndex,
      leagueRuleLookup,
      eloByDateCache: new Map<string, Map<string, number>>(),
    };
    return this.singleFixtureIndexCache;
  }

  public static getUnifiedHistoricalUniverse(
    scrapedMatchesOverride?: any[],
    h2hMapOverride?: Map<string, HeadToHeadMeasurement>
  ): HistoricalMatch[] {
    const canUseCache = !scrapedMatchesOverride && !h2hMapOverride && isSqliteEnabled();
    const signature = canUseCache ? this.getHistoricalUniverseSignature() : '';
    if (
      canUseCache &&
      this.universeCache &&
      this.universeCache.signature === signature &&
      Date.now() - this.universeCache.builtAt < runtimeConstraints.historicalUniverseTtlMs
    ) {
      return this.universeCache.matches;
    }

    const universeBuildStartedAt = Date.now();
    // perf/free-tier: narrow the SQL load to rows the in-memory filter below can
    // ever keep (current/previous season, or within the last 2 years). Seasons
    // start in July (see getSeasonForDateStr: month >= 6), so the earliest date
    // in the previous season is 1 July of its start year; the cutoff is the
    // earlier of that and 2 years ago. The in-memory filter below is unchanged
    // and remains the authority on what is kept.
    const universeSeasonParts = getCurrentSeason().split('/');
    const universePrevSeasonStartYear = Number.parseInt(universeSeasonParts[0], 10) - 1;
    const universePrevSeason = `${universePrevSeasonStartYear}/${universePrevSeasonStartYear + 1}`;
    const universeSeasonCutoffDate = `${universePrevSeasonStartYear}-07-01`;
    const universeTwoYearsAgoDate = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const universeCutoffDate =
      universeSeasonCutoffDate < universeTwoYearsAgoDate ? universeSeasonCutoffDate : universeTwoYearsAgoDate;
    const universe: HistoricalMatch[] = db.getHistoricalMatchesForUniverse(universeCutoffDate, [
      getCurrentSeason(),
      universePrevSeason,
    ]);
    let scrapedMatches: any[] | null =
      scrapedMatchesOverride ??
      db.getFlashscoreScrapedMatches(undefined, { includeJsonBlobs: false, sinceDate: universeCutoffDate });
    let scrapedShotsMap: Map<string, any> | null = scrapedMatchesOverride ? null : db.getScrapedMatchShotsMap();
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const h2hSeenKeys = new Set<string>();
    for (let i = 0; i < universe.length; i++) {
      const m = universe[i];
      if (m.id) {
        seenIds.add(m.id.replace(/^fs_hist_/, '').replace(/^fs_/, '').replace(/^hist_/, ''));
      }
      const d = normalizeDateStr(m.matchDate);
      const hk = m.homeTeam.toLowerCase().trim();
      const ak = m.awayTeam.toLowerCase().trim();
      if (d && hk && ak) {
        seenKeys.add(`${d}__${hk}__${ak}`);
        h2hSeenKeys.add(buildH2HProjectionKey(m.homeTeam, m.awayTeam, m.matchDate, { div: m.div, leagueName: m.leagueName }));
      }
    }

    for (let idx = 0; idx < scrapedMatches.length; idx++) {
      const sm = scrapedMatches[idx];
      if (sm.status !== 'FINISHED') continue;
      const h = sm.result?.home;
      const a = sm.result?.away;
      if (
        h === undefined ||
        h === null ||
        h === '' ||
        a === undefined ||
        a === null ||
        a === '' ||
        isNaN(Number(h)) ||
        isNaN(Number(a))
      ) {
        continue;
      }
      const cleanSmId = String(sm.matchId || '').replace(/^fs_hist_/, '').replace(/^fs_/, '').replace(/^hist_/, '');
      const dateStr = sm.date ? normalizeDateStr(sm.date.slice(0, 10)) : getRelativeDateStr(-30);
      const homeName = sm.home?.name || '';
      const awayName = sm.away?.name || '';
      if (!homeName || !awayName) continue;
      const key = `${dateStr}__${homeName.toLowerCase().trim()}__${awayName.toLowerCase().trim()}`;
      if ((cleanSmId && seenIds.has(cleanSmId)) || seenKeys.has(key)) {
        continue;
      }
      if (cleanSmId) seenIds.add(cleanSmId);
      seenKeys.add(key);

      const homeScore = parseInt(String(h), 10);
      const awayScore = parseInt(String(a), 10);
      const ftr: 'H' | 'D' | 'A' = homeScore > awayScore ? 'H' : homeScore < awayScore ? 'A' : 'D';
      const rawLeagueLabel = String(sm.leagueName || sm.stage || 'FLASHSCORE').trim();
      let canonicalDiv = rawLeagueLabel;
      let canonicalLeagueName = rawLeagueLabel;
      if (rawLeagueLabel && rawLeagueLabel !== 'FLASHSCORE') {
        const colonIdx = rawLeagueLabel.indexOf(':');
        if (sm.country || (colonIdx > 0 && colonIdx <= 24)) {
          const parsedCountry = String(sm.country || rawLeagueLabel.slice(0, colonIdx)).trim();
          const parsedTournament = colonIdx > 0 && !sm.country ? rawLeagueLabel.slice(colonIdx + 1).trim() : rawLeagueLabel;
          const mapped = flashscoreScraperService.mapToLeagueCode(parsedTournament, parsedCountry);
          canonicalDiv = mapped.code || rawLeagueLabel;
          canonicalLeagueName = mapped.name || rawLeagueLabel;
        } else {
          const mapped = mapTournamentToLeagueCode(rawLeagueLabel, '');
          if (mapped.code && mapped.code !== 'all') {
            canonicalDiv = mapped.code;
            canonicalLeagueName = mapped.name || rawLeagueLabel;
          }
        }
      }

      let shotStats = cleanSmId && scrapedShotsMap ? scrapedShotsMap.get(cleanSmId) : undefined;
      if (!shotStats && Array.isArray(sm.statistics) && sm.statistics.length > 0) {
        let hs: number | undefined;
        let asShots: number | undefined;
        let hst: number | undefined;
        let ast: number | undefined;
        let cornersHome: number | undefined;
        let cornersAway: number | undefined;
        let possessionHome: number | undefined;
        let possessionAway: number | undefined;
        for (const st of sm.statistics) {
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
            const pH = parseInt(hRaw, 10);
            const pA = parseInt(aRaw, 10);
            if (Number.isFinite(pH)) hs = pH;
            if (Number.isFinite(pA)) asShots = pA;
          } else if (cat.includes('corner kicks') || cat.includes('corners')) {
            const pH = parseInt(hRaw, 10);
            const pA = parseInt(aRaw, 10);
            if (Number.isFinite(pH)) cornersHome = pH;
            if (Number.isFinite(pA)) cornersAway = pA;
          } else if (cat.includes('ball possession') || cat.includes('possession')) {
            const pH = parseInt(hRaw.replace('%', ''), 10);
            const pA = parseInt(aRaw.replace('%', ''), 10);
            if (Number.isFinite(pH)) possessionHome = pH;
            if (Number.isFinite(pA)) possessionAway = pA;
          }
        }
        if (
          hs !== undefined ||
          asShots !== undefined ||
          hst !== undefined ||
          ast !== undefined ||
          cornersHome !== undefined ||
          cornersAway !== undefined
        ) {
          shotStats = { hs, asShots, hst, ast, cornersHome, cornersAway, possessionHome, possessionAway };
        }
      }

      const item: HistoricalMatch = {
        id: sm.matchId || `scraped_${idx}`,
        div: canonicalDiv,
        season: sm.season || getSeasonForDateStr(dateStr),
        leagueName: canonicalLeagueName,
        matchDate: dateStr,
        homeTeam: homeName,
        awayTeam: awayName,
        fthg: homeScore,
        ftag: awayScore,
        ftr,
        ...(shotStats?.hs !== undefined ? { hs: shotStats.hs } : {}),
        ...(shotStats?.asShots !== undefined ? { asShots: shotStats.asShots } : {}),
        ...(shotStats?.hst !== undefined ? { hst: shotStats.hst } : {}),
        ...(shotStats?.ast !== undefined ? { ast: shotStats.ast } : {}),
        ...(shotStats?.cornersHome !== undefined ? { cornersHome: shotStats.cornersHome } : {}),
        ...(shotStats?.cornersAway !== undefined ? { cornersAway: shotStats.cornersAway } : {}),
        ...(shotStats?.possessionHome !== undefined ? { possessionHome: shotStats.possessionHome } : {}),
        ...(shotStats?.possessionAway !== undefined ? { possessionAway: shotStats.possessionAway } : {}),
      };
      universe.push(item);
      h2hSeenKeys.add(buildH2HProjectionKey(item.homeTeam, item.awayTeam, item.matchDate, { div: item.div, leagueName: item.leagueName }));
    }

    // Release temporary scraped arrays/maps before streaming H2H history
    scrapedMatches = null;
    scrapedShotsMap = null;
    seenIds.clear();
    seenKeys.clear();

    if (h2hMapOverride) {
      const counter = { count: 0 };
      for (const h2h of h2hMapOverride.values()) {
        if (h2h) projectSingleH2HMeasurementToHistorical(h2h, h2hSeenKeys, universe, counter);
      }
    } else if (isSqliteEnabled()) {
      db.projectH2HMeasurementsToHistoricalInto(universe, h2hSeenKeys);
    }
    h2hSeenKeys.clear();

    const totalBeforeFilter = universe.length;
    const currentSeason = getCurrentSeason();
    const parts = currentSeason.split('/');
    const prevStart = parseInt(parts[0], 10) - 1;
    const prevEnd = parseInt(parts[1], 10) - 1;
    const prevSeason = `${prevStart}/${prevEnd}`;
    const twoYearsAgoMs = Date.now() - 2 * 365 * 24 * 60 * 60 * 1000;

    let writeIdx = 0;
    for (let i = 0; i < universe.length; i++) {
      const m = universe[i];
      if (isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam)) {
        continue;
      }
      const s = m.season;
      let keep = false;
      if (s && (s === currentSeason || s === prevSeason)) {
        keep = true;
      } else if (m.matchDate) {
        const d = parseDateMsNoon(m.matchDate);
        if (!isNaN(d) && d >= twoYearsAgoMs) keep = true;
      } else if (!s) {
        keep = true;
      }
      if (keep) {
        universe[writeIdx++] = m;
      }
    }
    universe.length = writeIdx;

    loggerService.addLog({
      level: 'INFO',
      category: 'ENGINE',
      source: 'ServerEngine',
      message: `Retrieved unified historical universe (last 2 seasons strictly enforced): ${universe.length} matches (from ${totalBeforeFilter} total)`,
    });
    if (canUseCache && signature && !isMemoryPressured('soft')) {
      this.universeCache = { signature, matches: universe, builtAt: Date.now() };
    } else if (isMemoryPressured('soft')) {
      this.universeCache = null;
    }
    // perf/free-tier: lightweight timing log (loggerService is error-only, so
    // timing goes to stdout with a consistent [Perf] prefix).
    console.log(
      `[Perf] historical universe build: ${universe.length} matches (loaded ${totalBeforeFilter}) in ${Date.now() - universeBuildStartedAt}ms`
    );
    return universe;
  }

  /**
   * Dynamically calculates rest days from scraped match calendars & timestamps
   */
  public static calculateDynamicRestDays(
    teamName: string,
    fixtureDateStr: string,
    allMatches: HistoricalMatch[],
    recentFormMatches?: TeamFormMatch[],
    competitionContext?: CompetitionContext | string | null
  ): number {
    if (!fixtureDateStr || !teamName) return undefined as any;
    const fixtureTime = parseDateMsNoon(fixtureDateStr);
    if (isNaN(fixtureTime)) return undefined as any;

    // 1. Inspect recent matches from H2H scraped feed (find the actual latest prior match regardless of array order)
    if (recentFormMatches && recentFormMatches.length > 0) {
      let latestRecentPriorTime = 0;
      for (const rm of recentFormMatches) {
        if (rm.date) {
          const matchTime = parseDateMsNoon(rm.date);
          if (!isNaN(matchTime) && matchTime < fixtureTime && matchTime > latestRecentPriorTime) {
            latestRecentPriorTime = matchTime;
          }
        }
      }
      if (latestRecentPriorTime > 0) {
        const diffDays = Math.round((fixtureTime - latestRecentPriorTime) / (1000 * 3600 * 24));
        if (diffDays >= 1) {
          return Math.min(28, diffDays);
        }
      }
    }

    // 2. Fallback to unified historical universe (O(1) WeakMap-indexed lookup)
    let latestPriorTime = 0;
    const teamHistory = getTeamHistoricalMatches(teamName, allMatches, competitionContext);

    for (const m of teamHistory) {
      if (m.matchDate) {
        const mt = parseDateMsNoon(m.matchDate);
        if (!isNaN(mt) && mt < fixtureTime && mt > latestPriorTime) {
          latestPriorTime = mt;
        }
      }
    }

    if (latestPriorTime > 0) {
      const diffDays = Math.round((fixtureTime - latestPriorTime) / (1000 * 3600 * 24));
      if (diffDays >= 1) {
        return Math.min(28, diffDays);
      }
    }

    return undefined as any;
  }

  private static normalizeStandingsUrl(url?: string): string {
    if (!url) return '';
    return url
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\/[^/]+/, '')
      .replace(/\/+$/, '');
  }

  private static tableContainsFixtureTeam(table: LeagueStandingTable, homeTeam: string, awayTeam: string): boolean {
    if (!table || !Array.isArray(table.table) || table.table.length === 0) return false;
    for (const row of table.table) {
      if (
        (homeTeam && teamMatchScore(homeTeam, row.teamName) > 0) ||
        (awayTeam && teamMatchScore(awayTeam, row.teamName) > 0)
      ) {
        return true;
      }
    }
    return false;
  }

  private static tableContainsBothTeams(table: LeagueStandingTable, homeTeam: string, awayTeam: string): boolean {
    if (!table || !Array.isArray(table.table) || table.table.length === 0 || !homeTeam || !awayTeam) return false;
    let hasHome = false;
    let hasAway = false;
    for (const row of table.table) {
      if (!hasHome && teamMatchScore(homeTeam, row.teamName) > 0) hasHome = true;
      if (!hasAway && teamMatchScore(awayTeam, row.teamName) > 0) hasAway = true;
      if (hasHome && hasAway) return true;
    }
    return false;
  }

  public static buildStandingsLookup(tables: LeagueStandingTable[]): StandingsLookupIndex {
    const byUrl = new Map<string, LeagueStandingTable>();
    const byKey = new Map<string, LeagueStandingTable[]>();
    const allTables: LeagueStandingTable[] = [];

    const addKey = (rawKey: string | undefined, table: LeagueStandingTable) => {
      if (!rawKey) return;
      const k = rawKey.trim().toLowerCase();
      if (!k) return;
      const list = byKey.get(k);
      if (!list) {
        byKey.set(k, [table]);
      } else if (!list.includes(table)) {
        list.push(table);
      }
    };

    for (const table of tables) {
      if (!table || !Array.isArray(table.table) || table.table.length === 0) continue;
      allTables.push(table);

      const normUrl = this.normalizeStandingsUrl(table.leagueUrl);
      if (normUrl && !byUrl.has(normUrl)) {
        byUrl.set(normUrl, table);
      }

      addKey(table.leagueCode, table);
      addKey(cleanStr(table.leagueCode), table);

      if (table.leagueName) {
        addKey(table.leagueName, table);
        addKey(cleanStr(table.leagueName), table);
      }
      if (table.country && table.leagueName) {
        addKey(`${table.country}_${table.leagueName}`, table);
        addKey(cleanStr(`${table.country}_${table.leagueName}`), table);
      }

      for (const alias of getLeagueAliases(table.leagueCode)) {
        addKey(alias, table);
        addKey(cleanStr(alias), table);
      }
      if (table.leagueName) {
        for (const alias of getLeagueAliases(table.leagueName)) {
          addKey(alias, table);
          addKey(cleanStr(alias), table);
        }
      }
    }

    return { byUrl, byKey, allTables };
  }

  public static resolveStandingsForFixture(
    fixture: Pick<Fixture, 'league' | 'leagueName' | 'leagueUrl' | 'homeTeam' | 'awayTeam'>,
    lookup: StandingsLookupIndex
  ): LeagueStandingTable | null {
    // 1. Exact tournament URL path match
    const normUrl = this.normalizeStandingsUrl(fixture.leagueUrl);
    if (normUrl) {
      const urlHit = lookup.byUrl.get(normUrl);
      if (urlHit) return urlHit;
    }

    // 2. Canonical code, cleaned slug, and alias lookup with team verification
    const probeKeys = new Set<string>();
    const pushKey = (val?: string) => {
      if (!val || val === 'ALL') return;
      const trimmed = val.trim().toLowerCase();
      if (trimmed) probeKeys.add(trimmed);
      const cleaned = cleanStr(val);
      if (cleaned) probeKeys.add(cleaned);
    };

    pushKey(fixture.league);
    pushKey(fixture.leagueName);
    if (fixture.league) {
      for (const a of getLeagueAliases(fixture.league)) pushKey(a);
    }
    if (fixture.leagueName) {
      for (const a of getLeagueAliases(fixture.leagueName)) pushKey(a);
    }

    let firstCandidate: LeagueStandingTable | null = null;
    let singleTeamCandidate: LeagueStandingTable | null = null;
    for (const key of probeKeys) {
      const candidates = lookup.byKey.get(key);
      if (!candidates) continue;
      for (const cand of candidates) {
        if (!firstCandidate) firstCandidate = cand;
        if (this.tableContainsBothTeams(cand, fixture.homeTeam, fixture.awayTeam)) {
          return cand;
        }
        if (!singleTeamCandidate && this.tableContainsFixtureTeam(cand, fixture.homeTeam, fixture.awayTeam)) {
          singleTeamCandidate = cand;
        }
      }
    }

    if (singleTeamCandidate) return singleTeamCandidate;

    // 3. Fallback team-pair resolution across domestic league standings tables (skip knockout/inter-league cups)
    const compStr = `${fixture.league || ''} ${fixture.leagueName || ''}`.toLowerCase();
    const isCupCompetition = /\b(cup|copa|coupe|coppa|pokal|taça|taca|trophy|shield|super cup|supercup|champions league|europa league|conference league|libertadores|sudamericana|friendly|world cup|euro|nations league|qualif)\b/i.test(compStr);
    if (!isCupCompetition) {
      for (const cand of lookup.allTables) {
        if (this.tableContainsBothTeams(cand, fixture.homeTeam, fixture.awayTeam)) {
          return cand;
        }
      }
    }

    return firstCandidate;
  }

  public static ensureVolatilitiesAndRulesFresh(
    matchesOverride?: HistoricalMatch[],
    settingsOverride?: EngineSettings
  ): {
    allMatches: HistoricalMatch[];
    volatilityRecords: LeagueVolatilityRecord[];
    leagueRules: LeagueRuleProfile[];
  } {
    const allMatches = matchesOverride ?? this.getUnifiedHistoricalUniverse();
    const settings = settingsOverride ?? (isSqliteEnabled() ? db.getSettings() : null) ?? { ...DEFAULT_ENGINE_SETTINGS };

    let volatilityRecords = isSqliteEnabled() ? db.getAllLeagueVolatilities() : [];
    const volNewestMs = volatilityRecords.reduce((mx, r) => {
      const t = r.updated_at ? Date.parse(r.updated_at) : 0;
      return Number.isFinite(t) && t > mx ? t : mx;
    }, 0);
    const volIsStale = volNewestMs > 0 && Date.now() - volNewestMs > 24 * 60 * 60 * 1000;
    const volMissingRho =
      volatilityRecords.length > 0 &&
      volatilityRecords.some((r) => !r.is_fallback && r.dixon_coles_rho === undefined);

    if (
      allMatches.length > 0 &&
      (volatilityRecords.length === 0 ||
        (allMatches.length >= 50 && volatilityRecords.every((r) => r.is_fallback)) ||
        (allMatches.length >= 150 && (volIsStale || volMissingRho)))
    ) {
      const calibrated = computeLeagueVolatilities(allMatches, {
        temperatureAlpha: settings.volatilityTemperatureAlpha ?? 1.0,
      });
      volatilityRecords = calibrated.records;
      if (isSqliteEnabled() && volatilityRecords.length > 0) {
        db.saveLeagueVolatilitiesBatch(volatilityRecords);
      }
      if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
        global.gc();
      }
    }

    const leagueRules = this.refreshAndPersistLeagueRules(allMatches, volatilityRecords);
    this.singleFixtureIndexCache = null;
    return { allMatches, volatilityRecords, leagueRules };
  }

  public static refreshAndPersistLeagueRules(
    matchesOverride?: HistoricalMatch[],
    volatilityRecordsOverride?: LeagueVolatilityRecord[]
  ): LeagueRuleProfile[] {
    const allMatches = matchesOverride ?? this.getUnifiedHistoricalUniverse();
    const volatilityRecords = volatilityRecordsOverride ?? (isSqliteEnabled() ? db.getAllLeagueVolatilities() : []);
    let settledPredictions: Fixture[] = [];
    if (isSqliteEnabled()) {
      try {
        settledPredictions = predictionsDb.getPredictions({
          state: 'completed',
          skipSort: true,
          skipFullFixtureJson: true,
        });
      } catch {}
    }
    const rules = learnLeagueRules(allMatches, {
      volatilityRecords,
      settledPredictions,
    });
    if (isSqliteEnabled() && rules.length > 0) {
      db.saveLeagueRulesBatch(rules);
    }
    this.singleFixtureIndexCache = null;
    return rules;
  }

  public static ensureCalibrationProfileFresh(
    matchesOverride?: HistoricalMatch[],
    options?: { force?: boolean; quiet?: boolean }
  ): CalibrationProfile | null {
    let activeProfile = isSqliteEnabled()
      ? db.getCalibrationProfile() || getActiveCalibrationProfile()
      : getActiveCalibrationProfile();
    const calAgeMs = activeProfile?.fittedAt ? Date.now() - Date.parse(activeProfile.fittedAt) : Infinity;
    const isStale = !activeProfile || !Number.isFinite(calAgeMs) || calAgeMs > 72 * 60 * 60 * 1000;

    if (options?.force || isStale) {
      const allMatches = matchesOverride ?? this.getUnifiedHistoricalUniverse();
      if (allMatches.length >= 250) {
        try {
          const recalibrated = recalibrateAndSaveLiveProfile(allMatches);
          if (recalibrated) {
            activeProfile = recalibrated;
            if (!options?.quiet) {
              loggerService.addLog({
                level: 'INFO',
                category: 'PREDICTION',
                source: 'ServerEngine',
                message: `Refreshed CalibrationProfile across ${allMatches.length} historical matches`,
              });
            }
          }
        } catch {}
        if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
          global.gc();
        }
      }
    }

    if (activeProfile) {
      setActiveCalibrationProfile(activeProfile);
    }

    let oddsCalProfile = isSqliteEnabled()
      ? db.getOddsAnchoredCalibrationProfile() || getActiveCalibrationProfile('ODDS_ANCHORED')
      : getActiveCalibrationProfile('ODDS_ANCHORED');
    const oddsCalAgeMs = oddsCalProfile?.fittedAt ? Date.now() - Date.parse(oddsCalProfile.fittedAt) : Infinity;
    const isOddsCalStale = !oddsCalProfile || !Number.isFinite(oddsCalAgeMs) || oddsCalAgeMs > 72 * 60 * 60 * 1000;

    if (isSqliteEnabled() && (options?.force || isOddsCalStale)) {
      try {
        const recalibratedOdds = recalibrateOddsAnchoredLiveProfile(matchesOverride);
        if (recalibratedOdds) {
          oddsCalProfile = recalibratedOdds;
          if (!options?.quiet) {
            loggerService.addLog({
              level: 'INFO',
              category: 'PREDICTION',
              source: 'ServerEngine',
              message: `Refreshed ODDS_ANCHORED CalibrationProfile (${recalibratedOdds.sampleCount} settled Melbet matches)`,
            });
          }
        }
      } catch {}
      if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
        global.gc();
      }
    }

    if (oddsCalProfile) {
      setActiveCalibrationProfile(oddsCalProfile);
    }

    return activeProfile ?? null;
  }

  public static async ensureCalibrationProfileFreshAsync(
    matchesOverride?: HistoricalMatch[],
    options?: {
      force?: boolean;
      quiet?: boolean;
      onProgress?: (text: string) => void;
      shouldCancel?: () => boolean;
    }
  ): Promise<CalibrationProfile | null> {
    let activeProfile = isSqliteEnabled()
      ? db.getCalibrationProfile() || getActiveCalibrationProfile()
      : getActiveCalibrationProfile();
    const calAgeMs = activeProfile?.fittedAt ? Date.now() - Date.parse(activeProfile.fittedAt) : Infinity;
    const isStale = !activeProfile || !Number.isFinite(calAgeMs) || calAgeMs > 72 * 60 * 60 * 1000;

    if ((options?.force || isStale) && !options?.shouldCancel?.()) {
      const allMatches = matchesOverride ?? this.getUnifiedHistoricalUniverse();
      if (allMatches.length >= 250) {
        try {
          options?.onProgress?.('Fitting baseline Platt calibration profile...');
          const recalibrated = await recalibrateAndSaveLiveProfileAsync(allMatches, {
            onProgress: (done, total) => {
              options?.onProgress?.(`Fitting baseline Platt calibration (${done}/${total} samples)...`);
            },
            shouldCancel: options?.shouldCancel,
          });
          if (recalibrated) {
            activeProfile = recalibrated;
          }
        } catch {}
        shrinkSqliteMemory(false);
        if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
          global.gc();
        }
      }
    }

    if (activeProfile) {
      setActiveCalibrationProfile(activeProfile);
    }

    let oddsCalProfile = isSqliteEnabled()
      ? db.getOddsAnchoredCalibrationProfile() || getActiveCalibrationProfile('ODDS_ANCHORED')
      : getActiveCalibrationProfile('ODDS_ANCHORED');
    const oddsCalAgeMs = oddsCalProfile?.fittedAt ? Date.now() - Date.parse(oddsCalProfile.fittedAt) : Infinity;
    const isOddsCalStale = !oddsCalProfile || !Number.isFinite(oddsCalAgeMs) || oddsCalAgeMs > 72 * 60 * 60 * 1000;

    if (isSqliteEnabled() && (options?.force || isOddsCalStale) && !options?.shouldCancel?.()) {
      try {
        options?.onProgress?.('Fitting Melbet odds-anchored calibration profile...');
        const recalibratedOdds = await recalibrateOddsAnchoredLiveProfileAsync(matchesOverride, {
          onProgress: (done, total) => {
            options?.onProgress?.(`Fitting Melbet odds calibration (${done}/${total} settled matches)...`);
          },
          shouldCancel: options?.shouldCancel,
        });
        if (recalibratedOdds) {
          oddsCalProfile = recalibratedOdds;
        }
      } catch {}
      shrinkSqliteMemory(false);
      if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
        global.gc();
      }
    }

    if (oddsCalProfile) {
      setActiveCalibrationProfile(oddsCalProfile);
    }

    return activeProfile ?? null;
  }

  public static predictFixtureUnified(
    fixture: Fixture,
    allMatches: HistoricalMatch[],
    settings: EngineSettings,
    cachedH2H?: HeadToHeadMeasurement | null,
    tacticalInput?: any,
    scrapedMap?: Map<string, any>,
    historicalContextOverride?: HistoricalMatch[],
    eloRatingsMap?: Map<string, number>,
    standingsOverride?: LeagueStandingTable | null,
    volatilityLookup?: LeagueVolatilityLookup | null,
    standingsStrengthIndexOverride?: StandingsStrengthIndex | null,
    options?: {
      effectiveMinDepth?: number;
      calibrationProfile?: CalibrationProfile | null;
      beforeDate?: string;
      excludeFixtureId?: string;
      leagueRuleLookup?: LeagueRuleLookup | null;
      leagueRule?: LeagueRuleProfile | LeagueRuleContext | null;
      eloIsAlreadyCausal?: boolean;
      /** Fix 6 — extra shrinkage toward the league average for thin-data
       * fixtures; spread through to predictMatch (see poisson.ts). */
      thinDataShrinkage?: number;
    }
  ): Fixture {
    // Standardize date/time for the incoming fixture
    const f = {
      ...fixture,
      matchDate: normalizeDateStr(fixture.matchDate),
      kickOffTime: normalizeTimeStr(fixture.kickOffTime)
    };
    let historicalContext: HistoricalMatch[];
    if (historicalContextOverride !== undefined) {
      historicalContext = historicalContextOverride;
    } else {
      historicalContext = getMatchesForLeague(allMatches, f.league, f.leagueName);
    }

    // Dynamically calculate rest days if not already provided
    const fixtureCompCtx: CompetitionContext = {
      div: f.league,
      leagueName: f.leagueName,
      stage: f.stage,
    };
    const restDaysHome = tacticalInput?.restDaysHome ?? f.restDaysHome ?? this.calculateDynamicRestDays(
      f.homeTeam,
      f.matchDate,
      allMatches,
      cachedH2H?.homeRecentMatches,
      fixtureCompCtx
    );
    const restDaysAway = tacticalInput?.restDaysAway ?? f.restDaysAway ?? this.calculateDynamicRestDays(
      f.awayTeam,
      f.matchDate,
      allMatches,
      cachedH2H?.awayRecentMatches,
      fixtureCompCtx
    );

    const infoItems = tacticalInput?.information || f.information;
    let parsedHomeMissing = 0;
    let parsedAwayMissing = 0;
    if (Array.isArray(infoItems) && infoItems.length > 0) {
      const homeLower = (f.homeTeam || '').toLowerCase();
      const awayLower = (f.awayTeam || '').toLowerCase();
      for (const item of infoItems) {
        const cat = String(item?.category || '').toLowerCase();
        const val = String(item?.value || '');
        if (!cat.includes('missing') && !cat.includes('injury') && !cat.includes('suspension')) continue;
        const valLower = val.toLowerCase();
        const colonIdx = val.indexOf(':');
        const listPart = colonIdx >= 0 ? val.slice(colonIdx + 1) : val;
        const count = listPart
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length >= 2).length;
        if (count <= 0) continue;
        if (homeLower && valLower.includes(homeLower)) {
          parsedHomeMissing += count;
        }
        if (awayLower && valLower.includes(awayLower)) {
          parsedAwayMissing += count;
        }
      }
    }

    const mergedTacticalInput = {
      ...tacticalInput,
      restDaysHome,
      restDaysAway,
      recentMatchesHome: cachedH2H?.homeRecentMatches,
      recentMatchesAway: cachedH2H?.awayRecentMatches,
      information: infoItems,
      stage: tacticalInput?.stage || f.stage,
      homeMissingCount:
        typeof tacticalInput?.homeMissingCount === 'number'
          ? tacticalInput.homeMissingCount
          : parsedHomeMissing > 0
          ? parsedHomeMissing
          : undefined,
      awayMissingCount:
        typeof tacticalInput?.awayMissingCount === 'number'
          ? tacticalInput.awayMissingCount
          : parsedAwayMissing > 0
          ? parsedAwayMissing
          : undefined,
    };

    const effectiveBeforeDate = options?.beforeDate ? normalizeDateStr(options.beforeDate) : f.matchDate;
    const todayStr = getRelativeDateStr(0);
    const isHistoricalEvalDate = Boolean(effectiveBeforeDate && todayStr && effectiveBeforeDate < todayStr);

    const sharedSingleCaches =
      !volatilityLookup ||
      standingsStrengthIndexOverride === undefined ||
      (!options?.leagueRule && !options?.leagueRuleLookup) ||
      eloRatingsMap === undefined
        ? this.getOrBuildSingleFixtureCaches()
        : null;

    const effectiveVolLookup = volatilityLookup ?? sharedSingleCaches?.volatilityLookup ?? null;

    const resolvedStandings =
      standingsOverride !== undefined
        ? standingsOverride
        : isHistoricalEvalDate
        ? null
        : ((db.getLeagueStandings(f.league, f.leagueUrl, f.leagueName) as LeagueStandingTable | null) || null);

    let volCfg: {
      leagueId?: string;
      leagueName?: string;
      volatilityCoefficient?: number;
      temperatureAlpha?: number;
      dixonColesRho?: number;
      isFallback?: boolean;
    };
    if (effectiveVolLookup) {
      const resolvedVol = resolveLeagueVolatility(effectiveVolLookup, f.league, f.leagueName);
      volCfg = {
        leagueId: resolvedVol.record?.league_id || f.league || 'DEFAULT',
        leagueName: resolvedVol.record?.league_name || f.leagueName,
        volatilityCoefficient: resolvedVol.volatilityCoefficient,
        temperatureAlpha: resolvedVol.temperatureAlpha,
        dixonColesRho: resolvedVol.dixonColesRho,
        isFallback: resolvedVol.isFallback,
      };
    } else {
      const singleRec = db.getLeagueVolatility(f.league, f.leagueName);
      volCfg = singleRec
        ? {
            leagueId: singleRec.league_id,
            leagueName: singleRec.league_name,
            volatilityCoefficient: singleRec.volatility_coefficient,
            temperatureAlpha: singleRec.temperature_alpha ?? settings?.volatilityTemperatureAlpha ?? 1.0,
            dixonColesRho: singleRec.dixon_coles_rho,
            isFallback: singleRec.is_fallback,
          }
        : {
            leagueId: f.league || 'DEFAULT',
            leagueName: f.leagueName,
            volatilityCoefficient: 1.0,
            temperatureAlpha: settings?.volatilityTemperatureAlpha ?? 1.0,
            isFallback: true,
          };
    }

    const resolvedStandingsStrengthIndex =
      standingsStrengthIndexOverride !== undefined
        ? standingsStrengthIndexOverride
        : isHistoricalEvalDate
        ? null
        : sharedSingleCaches?.standingsStrengthIndex ??
          ApexEngine.buildStandingsStrengthIndex(
            isSqliteEnabled()
              ? db.getAllLeagueStandingsTables()
              : (resolvedStandings ? [resolvedStandings] : [])
          );

    const effectiveLeagueRuleLookup = options?.leagueRuleLookup ?? sharedSingleCaches?.leagueRuleLookup ?? null;
    const resolvedLeagueRule =
      options?.leagueRule ??
      (effectiveLeagueRuleLookup
        ? resolveLeagueRule(effectiveLeagueRuleLookup, f.league, f.leagueName, mergedTacticalInput.stage)
        : isSqliteEnabled()
        ? db.getLeagueRule(f.league, f.leagueName)
        : null);

    let effectiveEloMap = eloRatingsMap;
    let eloIsAlreadyCausal = Boolean(options?.eloIsAlreadyCausal);
    if (!effectiveEloMap && sharedSingleCaches) {
      const dateCacheKey = effectiveBeforeDate || '__ALL__';
      effectiveEloMap = sharedSingleCaches.eloByDateCache.get(dateCacheKey);
      if (!effectiveEloMap) {
        const refMs = effectiveBeforeDate ? parseDateMsNoon(effectiveBeforeDate) : undefined;
        const singleVolCache = new Map<string, number>();
        const volGetter = (div?: string, lName?: string) => {
          if (!effectiveVolLookup) return 1.0;
          const k = `${div || ''}\u0000${lName || ''}`;
          let v = singleVolCache.get(k);
          if (v === undefined) {
            v = resolveLeagueVolatility(effectiveVolLookup, div, lName).volatilityCoefficient;
            singleVolCache.set(k, v);
          }
          return v;
        };
        effectiveEloMap = ApexEngine.computeAugmentedEloRatings(
          allMatches,
          volGetter,
          Number.isFinite(refMs) ? refMs : undefined,
          effectiveBeforeDate ? { beforeDateStr: effectiveBeforeDate } : undefined
        );
        if (runtimeConstraints.isLowMemoryMode && sharedSingleCaches.eloByDateCache.size >= 3) {
          sharedSingleCaches.eloByDateCache.clear();
        }
        sharedSingleCaches.eloByDateCache.set(dateCacheKey, effectiveEloMap);
      }
      eloIsAlreadyCausal = true;
    }

    // #7 — odds staleness: stamp the odds snapshot used for this prediction
    // (capture time + age), and record the FIRST odds seen for the fixture
    // as opening odds. Live predictions only — never fabricate stamps for
    // historical eval dates. The stamped odds flow into the stored
    // prediction (prediction.marketOdds / oddsCapturedAt) and drive the
    // market-blend down-weighting for stale odds in predictMatch.
    const stampedMarketOdds = this.stampOddsForPrediction(f, isHistoricalEvalDate);

    const { prediction, homeStats, awayStats } = ApexEngine.predictMatch(
      f.homeTeam,
      f.awayTeam,
      historicalContext,
      settings,
      cachedH2H,
      allMatches,
      mergedTacticalInput,
      resolvedStandings,
      effectiveEloMap,
      stampedMarketOdds,
      {
        ...volCfg,
        leagueRule: resolvedLeagueRule,
      },
      resolvedStandingsStrengthIndex,
      {
        ...options,
        leagueRule: resolvedLeagueRule,
        beforeDate: options?.beforeDate ?? f.matchDate,
        excludeFixtureId: options?.excludeFixtureId ?? f.id,
        eloIsAlreadyCausal,
      }
    );

    const { markets, mostLikelyOutcome, bestValueBet } = ApexEngine.calculateMarkets(
      prediction,
      settings,
      f.homeTeam,
      f.awayTeam,
      stampedMarketOdds,
      {
        effectiveMinDepth: options?.effectiveMinDepth,
        leagueRule: resolvedLeagueRule,
      }
    );

    const sm = scrapedMap
      ? (scrapedMap.get(f.id) ||
         scrapedMap.get(f.id.replace('fs_', '')) ||
         scrapedMap.get(`${(f.homeTeam || '').toLowerCase()}__${(f.awayTeam || '').toLowerCase()}`))
      : undefined;

    const stage = sm?.stage || f.stage;
    const homeBadge = sm?.home?.image || f.homeBadge;
    const awayBadge = sm?.away?.image || f.awayBadge;
    const information = sm?.information && sm.information.length > 0 ? sm.information : f.information;
    const statistics = sm?.statistics && sm.statistics.length > 0 ? sm.statistics : f.statistics;
    const resultDetails = sm?.result
      ? {
          regulationTime: sm.result.regulationTime,
          penalties: sm.result.penalties,
        }
      : f.resultDetails;

    const enrichedPrediction = {
      ...prediction,
      mostLikelyOutcome,
      bestValueBet,
    };

    return {
      ...f,
      stage,
      homeBadge,
      awayBadge,
      information,
      statistics,
      resultDetails,
      restDaysHome,
      restDaysAway,
      prediction: enrichedPrediction,
      markets,
      mostLikelyOutcome,
      homeStats,
      awayStats,
      measurements: prediction.measurements,
    };
  }

  /**
   * #7 — Odds staleness helpers.
   *
   * `stampOddsForPrediction` attaches `oddsCapturedAt` + `oddsAgeMinutes`
   * to the odds snapshot and records opening odds on first sight.
   * `captureClosingOdds` records the last pre-kickoff odds as the closing
   * line (call it from the sync job at kickoff) so CLV is measured from
   * captured open/close, not approximated. `needsRepPrediction` says
   * whether a stored prediction is stale enough to re-run near kickoff
   * (kickoff within ~3h and odds moved >5%, or odds >30 min old).
   * `repredictFixtureIfStale` runs predictFixtureUnified only when needed
   * and returns the original fixture otherwise.
   */
  public static stampOddsForPrediction(
    fixture: Fixture,
    isHistoricalEval = false
  ): ScrapedMarketOdds | null | undefined {
    const odds = fixture.marketOdds;
    if (!odds || isHistoricalEval) return odds;
    const capturedAt = odds.oddsCapturedAt || odds.fetchedAt || new Date().toISOString();
    const ageMinutes = Math.max(
      0,
      Math.round((Date.now() - Date.parse(capturedAt)) / 60000)
    );
    return {
      ...odds,
      oddsCapturedAt: capturedAt,
      oddsAgeMinutes: Number.isFinite(ageMinutes) ? ageMinutes : undefined,
      openingHomeOdds: odds.openingHomeOdds ?? odds.homeOdds,
      openingDrawOdds: odds.openingDrawOdds ?? odds.drawOdds,
      openingAwayOdds: odds.openingAwayOdds ?? odds.awayOdds,
      openingOver25Odds: odds.openingOver25Odds ?? odds.over25Odds,
    };
  }

  public static captureClosingOdds(
    fixture: Fixture,
    latestOdds?: ScrapedMarketOdds | null
  ): Fixture {
    const odds = latestOdds || fixture.marketOdds;
    if (!odds || !fixture.marketOdds) return fixture;
    return {
      ...fixture,
      marketOdds: {
        ...fixture.marketOdds,
        closingHomeOdds: odds.homeOdds ?? fixture.marketOdds.closingHomeOdds,
        closingDrawOdds: odds.drawOdds ?? fixture.marketOdds.closingDrawOdds,
        closingAwayOdds: odds.awayOdds ?? fixture.marketOdds.closingAwayOdds,
        closingOver25Odds: odds.over25Odds ?? fixture.marketOdds.closingOver25Odds,
      },
    };
  }

  public static needsRepPrediction(
    fixture: Fixture,
    latestOdds?: ScrapedMarketOdds | null,
    nowMs = Date.now()
  ): boolean {
    const pred = fixture.prediction;
    if (!pred) return true;
    const kickoffMs = fixture.timestamp
      ? fixture.timestamp
      : Date.parse(`${fixture.matchDate}T${fixture.kickOffTime || '00:00'}:00Z`);
    if (!Number.isFinite(kickoffMs)) return false;
    const minsToKickoff = (kickoffMs - nowMs) / 60000;
    if (minsToKickoff < 0 || minsToKickoff > REPREDICT_NEAR_KICKOFF_MINUTES) return false;
    const age = pred.oddsAgeMinutes;
    if (age !== undefined && age > ODDS_STALE_AFTER_MINUTES) return true;
    const oldOdds = pred.marketOdds;
    const fresh = latestOdds || fixture.marketOdds;
    if (!oldOdds || !fresh) return false;
    const moved = (a?: number, b?: number) =>
      a !== undefined && b !== undefined && a > 1.01 && b > 1.01 && Math.abs(b / a - 1) > REPREDICT_ODDS_MOVE_PCT;
    return (
      moved(oldOdds.homeOdds, fresh.homeOdds) ||
      moved(oldOdds.drawOdds, fresh.drawOdds) ||
      moved(oldOdds.awayOdds, fresh.awayOdds) ||
      moved(oldOdds.over25Odds, fresh.over25Odds)
    );
  }

  public static repredictFixtureIfStale(
    fixture: Fixture,
    allMatches: HistoricalMatch[],
    settings: EngineSettings,
    latestOdds?: ScrapedMarketOdds | null,
    nowMs = Date.now()
  ): Fixture {
    if (!this.needsRepPrediction(fixture, latestOdds, nowMs)) return fixture;
    const refreshed: Fixture = latestOdds
      ? { ...fixture, marketOdds: { ...fixture.marketOdds, ...latestOdds, openingHomeOdds: fixture.marketOdds?.openingHomeOdds ?? latestOdds.homeOdds, openingDrawOdds: fixture.marketOdds?.openingDrawOdds ?? latestOdds.drawOdds, openingAwayOdds: fixture.marketOdds?.openingAwayOdds ?? latestOdds.awayOdds, openingOver25Odds: fixture.marketOdds?.openingOver25Odds ?? latestOdds.over25Odds } }
      : fixture;
    return this.predictFixtureUnified(refreshed, allMatches, settings);
  }

  /**
   * Deterministic 5-Pillar Data Availability measurement.
   * The score is REPORTING ONLY: since the 70% gate removal (2026-12-31)
   * nothing is blocked on it — every upcoming match gets a prediction and
   * thin ones are shrunk toward the league average instead. `isEligible`
   * records whether the fixture meets the former 70% bar (score >= 0.70
   * plus valid home/away history); it is a score-band label for the
   * completeness report, not a prediction gate. The only fixtures that
   * still cannot be predicted are ones with no usable team names at all
   * (the early return below) — there is no match to predict.
   */
  public static calculateDataAvailability(
    fixture: Fixture,
    allMatches: HistoricalMatch[],
    cachedH2H?: HeadToHeadMeasurement | null,
    precomputed?: {
      leagueCountCache?: Map<string, number>;
      standingsTable?: LeagueStandingTable | null;
      quiet?: boolean;
      /** Fix 8 — when provided, 0-depth teams are diagnosed (cross-cohort
       * / variant-name history) and the result recorded here, keyed by
       * team name. Diagnostic only; never changes the gate outcome. */
      matchMissDiagnostics?: Map<string, TeamHistoryMissDiagnosis>;
    }
  ): { score: number; isEligible: boolean; missingFields: string[]; effectiveMinDepth?: number; thinDataCandidate?: boolean } {
    let score = 0;
    const missingFields: string[] = [];

    // 1. Core Match Identification & Metadata & Team Info Availability (Weight: 20% = 0.20)
    const hasHome = Boolean(
      fixture.homeTeam &&
      fixture.homeTeam.trim().length >= 2 &&
      !/^home|tbd|unknown|tba$/i.test(fixture.homeTeam.trim())
    );
    const hasAway = Boolean(
      fixture.awayTeam &&
      fixture.awayTeam.trim().length >= 2 &&
      !/^away|tbd|unknown|tba$/i.test(fixture.awayTeam.trim())
    );
    const hasDate = Boolean(fixture.matchDate && fixture.matchDate.trim().length >= 4);
    const hasLeague = Boolean((fixture.league && fixture.league !== 'ALL') || fixture.leagueName);

    // 1. Core Match Identification & Metadata (Weight: 15% = 0.15)
    if (hasHome && hasAway && hasDate && hasLeague) {
      score += 0.15;
    } else {
      if (!hasHome) missingFields.push('homeTeam_info_unavailable');
      if (!hasAway) missingFields.push('awayTeam_info_unavailable');
      if (!hasDate) missingFields.push('matchDate');
      if (!hasLeague) missingFields.push('league');
    }

    if (!hasHome || !hasAway) {
      return {
        score: Number(score.toFixed(2)),
        isEligible: false,
        missingFields,
        effectiveMinDepth: 0,
        thinDataCandidate: false,
      };
    }

    // Resolve standings depth per team if standings table exists
    const standingsPair = precomputed?.standingsTable
      ? ApexEngine.findMatchedStandingsPair(fixture.homeTeam, fixture.awayTeam, precomputed.standingsTable)
      : { homeMatch: null, awayMatch: null };
    const homeStandingsPlayed = standingsPair.homeMatch?.entry?.played || 0;
    const awayStandingsPlayed = standingsPair.awayMatch?.entry?.played || 0;

    const fixtureCompCtx = {
      div: fixture.league,
      leagueName: fixture.leagueName,
      stage: fixture.stage,
    };

    // 2. Home Team Historical Depth (Weight: 25% = 0.25) - O(1) WeakMap-indexed lookup
    // Note: finished flashscore_scraped_matches are already unified into `allMatches`.
    const homeMatchesCount = fixture.homeTeam ? getTeamHistoricalMatches(fixture.homeTeam, allMatches, fixtureCompCtx).length : 0;
    const homeRecentCount = cachedH2H?.homeRecentMatches?.length || 0;
    const actualHomeDepth = Math.max(homeMatchesCount, homeRecentCount);
    const hasHomeStandingsDepth = homeStandingsPlayed >= 2;
    const effectiveHomeDepth = Math.max(actualHomeDepth, hasHomeStandingsDepth ? homeStandingsPlayed : 0);

    // 3. Away Team Historical Depth (Weight: 25% = 0.25) - O(1) WeakMap-indexed lookup
    const awayMatchesCount = fixture.awayTeam ? getTeamHistoricalMatches(fixture.awayTeam, allMatches, fixtureCompCtx).length : 0;
    const awayRecentCount = cachedH2H?.awayRecentMatches?.length || 0;
    const actualAwayDepth = Math.max(awayMatchesCount, awayRecentCount);
    const hasAwayStandingsDepth = awayStandingsPlayed >= 2;
    const effectiveAwayDepth = Math.max(actualAwayDepth, hasAwayStandingsDepth ? awayStandingsPlayed : 0);

    // Fix 8 — diagnostic only: a team with 0 history and no standings
    // depth may still have history bucketed under another cohort or a
    // variant name. Record it for the run's matching-miss report; this
    // never feeds back into depth or eligibility.
    const diagnostics = precomputed?.matchMissDiagnostics;
    if (diagnostics && diagnostics.size < 500) {
      if (actualHomeDepth === 0 && !hasHomeStandingsDepth && fixture.homeTeam && !diagnostics.has(fixture.homeTeam)) {
        const d = diagnoseTeamHistoryMiss(fixture.homeTeam, allMatches, fixtureCompCtx);
        if (d) diagnostics.set(fixture.homeTeam, d);
      }
      if (actualAwayDepth === 0 && !hasAwayStandingsDepth && fixture.awayTeam && !diagnostics.has(fixture.awayTeam)) {
        const d = diagnoseTeamHistoryMiss(fixture.awayTeam, allMatches, fixtureCompCtx);
        if (d) diagnostics.set(fixture.awayTeam, d);
      }
    }

    const hasTeamInfoOrStanding =
      actualHomeDepth >= 1 || actualAwayDepth >= 1 || Boolean(standingsPair.homeMatch || standingsPair.awayMatch);
    if (!hasTeamInfoOrStanding) {
      missingFields.push('team_info_or_league_standing_missing');
    }

    // Verified league standings (played >= 2) supply real GF/GA/W/D/L anchoring used natively by ApexEngine
    const hasValidHomeHistory = actualHomeDepth >= 2 || hasHomeStandingsDepth;
    if (hasValidHomeHistory && effectiveHomeDepth >= 6) {
      score += 0.25;
    } else if (hasValidHomeHistory && effectiveHomeDepth >= 3) {
      score += 0.20;
    } else if (hasValidHomeHistory) {
      score += 0.14;
    } else {
      missingFields.push('home_historical_depth');
    }

    const hasValidAwayHistory = actualAwayDepth >= 2 || hasAwayStandingsDepth;
    if (hasValidAwayHistory && effectiveAwayDepth >= 6) {
      score += 0.25;
    } else if (hasValidAwayHistory && effectiveAwayDepth >= 3) {
      score += 0.20;
    } else if (hasValidAwayHistory) {
      score += 0.14;
    } else {
      missingFields.push('away_historical_depth');
    }

    // 4. League & Baseline Scoring Context (Weight: 12% = 0.12) - Memoized per league
    const leagueName = (fixture.league && fixture.league !== 'ALL' ? fixture.league : '') || fixture.leagueName || '';
    const leagueCacheKey = `${fixture.league || ''}::${fixture.leagueName || ''}`;
    let leagueMatchesCount: number;
    if (!leagueName || leagueName === 'ALL') {
      leagueMatchesCount = 0;
    } else if (precomputed?.leagueCountCache?.has(leagueCacheKey)) {
      leagueMatchesCount = precomputed.leagueCountCache.get(leagueCacheKey)!;
    } else {
      leagueMatchesCount = hasAnyMatchesForLeague(allMatches, leagueName) ? 1 : 0;
      precomputed?.leagueCountCache?.set(leagueCacheKey, leagueMatchesCount);
    }

    const hasStandingsBaseline = Boolean(
      precomputed?.standingsTable &&
      Array.isArray(precomputed.standingsTable.table) &&
      precomputed.standingsTable.table.some((r) => r.played > 0)
    );

    if (leagueMatchesCount >= 1 || hasStandingsBaseline) {
      score += 0.12;
    } else {
      missingFields.push('league_scoring_baselines');
    }

    // 5. Market Odds / Context / H2H Data (Weight: 23% = 0.23)
    // Ensures unanchored STATS_ONLY fixtures (no Melbet odds) cap <= 0.87 (< 0.90)
    // while depth >= 6 + Melbet odds + H2H achieves 0.96 (> 0.90).
    const hasOdds = Boolean(fixture.marketOdds?.provider === 'MELBET' || fixture.marketOdds);
    const hasH2H = Boolean(
      (cachedH2H && (cachedH2H.matchesCount > 0 || (cachedH2H.homeRecentMatches?.length ?? 0) >= 4 || (cachedH2H.awayRecentMatches?.length ?? 0) >= 4)) ||
      (fixture.prediction?.measurements?.h2h && fixture.prediction.measurements.h2h.matchesCount > 0)
    );
    const hasMeaningfulInfo =
      Array.isArray(fixture.information) &&
      fixture.information.some((item) => {
        const cat = String(item?.category || '').toLowerCase();
        return cat === 'missing players' || cat === 'referee' || cat === 'venue';
      });
    const hasNonEmptyStats = Array.isArray(fixture.statistics)
      ? fixture.statistics.length > 0
      : Boolean(fixture.statistics);
    const hasExternalTactical = Boolean(hasMeaningfulInfo || hasNonEmptyStats);

    let pillar5Score = 0;
    if (hasOdds) pillar5Score += 0.13;
    if (hasH2H) pillar5Score += 0.06;
    if (hasExternalTactical) pillar5Score += 0.04;
    pillar5Score = Math.min(0.23, pillar5Score);

    if (pillar5Score > 0) {
      score += pillar5Score;
    } else {
      missingFields.push('market_or_h2h_context');
    }

    const effectiveMinDepth = Math.min(effectiveHomeDepth, effectiveAwayDepth);
    const clampedScore = Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0;
    const roundedScore = Number(clampedScore.toFixed(2));
    // Former 70% gate, kept as a reporting measure only: meets the old bar
    // (score >= 0.70 plus valid home/away history). Nothing in the app
    // blocks on this anymore (gate removed 2026-12-31).
    const isEligible =
      roundedScore >= 0.70 &&
      hasValidHomeHistory &&
      hasValidAwayHistory &&
      hasTeamInfoOrStanding &&
      hasHome &&
      hasAway;

    // Thin-data candidate: the shallowest team is under 6 deep (0–5),
    // so the fixture gets extra shrinkage toward the league average and
    // a LOW conviction cap instead of being skipped. The old 2–5 band
    // plus the old 0–1 hard floor are both in here now — depth 0–1 can
    // never reach 0.70 on score alone, so it always lands in this path.
    const thinDataCandidate =
      hasHome &&
      hasAway &&
      effectiveMinDepth <= 5;

    return {
      score: roundedScore,
      isEligible,
      missingFields,
      effectiveMinDepth,
      thinDataCandidate,
    };
  }

  /**
   * Thin-data shrinkage for a fixture, from the shallowest team's
   * effective depth: (6 − depth) × 10% toward the league average
   * (depth 0 → 0.6, 1 → 0.5, …, 5 → 0.1; depth ≥ 6 → 0, no shrinkage).
   * Applied to every fixture below the former 70% bar — the old 2–5
   * thin band and the old 0–1 hard floor alike — so newly admitted
   * thin matches are predicted shrunk, capped at LOW conviction, with
   * a doubled EV bar (see calculateMarkets), never skipped.
   */
  public static thinDataShrinkageForDepth(effectiveMinDepth?: number): number {
    if (effectiveMinDepth === undefined || effectiveMinDepth >= 6) return 0;
    return Number(((6 - Math.max(0, Math.min(5, effectiveMinDepth))) * 0.1).toFixed(2));
  }

  public static async recalculateUpcomingFromDbInChunks(
    upcomingFixtures: Fixture[],
    chunkSize = 150,
    onProgress?: (processed: number, total: number, predicted: number, skipped: number) => void,
    options?: {
      skipRemoteH2H?: boolean;
      shouldCancel?: () => boolean;
      alreadyClearedUpcoming?: boolean;
      collectFixtures?: boolean;
      precomputedMatches?: HistoricalMatch[];
      precomputedVolatilityRecords?: LeagueVolatilityRecord[];
      precomputedLeagueRules?: LeagueRuleProfile[];
      precomputedCalibrationProfile?: CalibrationProfile | null;
      /** PHASE 1 COUNTERS (2027-01-02): when provided, inline H2H
       * consultations are classified into the H2H miss split.
       * Omitted by non-Full-Sync callers. */
      counters?: SyncCounters;
    }
  ): Promise<{
    predictedCount: number;
    skippedCount: number;
    melbetOddsCount: number;
    highData90Count: number;
    simplexNormalizedCount: number;
    /** Fix 7 — fixtures whose previous prediction was kept stale on a
     * first consecutive metadata failure instead of being deleted. */
    staleKeptCount: number;
    /** Fix 6 — predictions emitted for thin-data fixtures (below the
     * former 70% bar, depth 0–5) with extra shrinkage, capped at LOW
     * conviction. */
    thinDataPredictedCount: number;
    /** Fix 3 (coverage 745/1495) — per-run skip-reason breakdown, so the
     * sync log can say *why* fixtures were skipped instead of just how
     * many. The 70% gate is gone (2026-12-31): the only fixtures still
     * skipped are ones with no usable team names (missingMetadata) and
     * per-fixture errors. */
    skipReasons: {
      missingMetadata: number;
      errors: number;
      matchingMissCohort: number;
      matchingMissNameVariant: number;
    };
    fixtures: Fixture[];
    /**
     * PHASE 1 COUNTERS (2027-01-02, item 3): Stage 4 timing split —
     * total wall time, time inside the synchronous predict call
     * (engine CPU), and time awaiting inline remote H2H fetches.
     * The rest of Stage 4's time is DB writes / chunk overhead.
     */
    timing: {
      totalMs: number;
      engineCpuMs: number;
      h2hWaitMs: number;
      fixtures: number;
    };
  }> {
    // PHASE 1 COUNTERS (item 3): Stage 4 timing split — wall time of
    // this run, time inside the synchronous predict call (engine
    // CPU), and time awaiting inline remote H2H fetches. Timers only;
    // no behaviour change.
    const recalcStartMs = Date.now();
    let engineCpuMs = 0;
    let h2hWaitMs = 0;
    const skipRemoteH2H = options?.skipRemoteH2H ?? false;
    const collectFixtures = options?.collectFixtures ?? true;
    const settings: EngineSettings = db.getSettings() || { ...DEFAULT_ENGINE_SETTINGS };
    // Thin-data shrinkage is flag-gated, default ON. The flag no longer
    // means "go back to skipping" — the 70% gate is gone (2026-12-31) and
    // nothing is skipped for thin data anymore. Opt-out (set
    // predictThinDataWithShrinkage: false) now means "predict thin
    // fixtures without the extra shrinkage toward the league average".
    // The synthetic A/B harness (scripts/engine-ab.ts `runThinDataAB`)
    // shows extra shrinkage is a wash vs no shrinkage and thin
    // predictions sit close to full-history defaults, so the flag ships on.
    const thinDataEnabled = settings.predictThinDataWithShrinkage !== false;

    const seenIds = new Set<string>();
    const validFixtures: Fixture[] = [];
    for (let i = 0; i < upcomingFixtures.length; i++) {
      const f = upcomingFixtures[i];
      if (!f?.id || seenIds.has(f.id)) continue;
      if (isHardExcludedMatch(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
        continue;
      }
      seenIds.add(f.id);
      validFixtures.push(f);
    }

    if (Date.now() - this.lastMelbetOddsPurgeAt > 10 * 60_000) {
      this.lastMelbetOddsPurgeAt = Date.now();
      db.purgeNonMelbetOddsCache();
    }

    // Sort fixtures by (matchDate ASC, league ASC) so only 1 causal Elo map and 1 league context
    // slice need to stay resident at any point during chunked batch recalculation.
    validFixtures.sort((a, b) => {
      const da = normalizeDateStr(a.matchDate || '');
      const dbStr = normalizeDateStr(b.matchDate || '');
      if (da !== dbStr) return da < dbStr ? -1 : 1;
      const la = `${a.league || ''}::${a.leagueName || ''}`;
      const lb = `${b.league || ''}::${b.leagueName || ''}`;
      if (la !== lb) return la < lb ? -1 : 1;
      return String(a.id).localeCompare(String(b.id));
    });

    const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

    const allMatches = options?.precomputedMatches ?? this.getUnifiedHistoricalUniverse();
    console.log(`[ServerEngine] Recalculating ${validFixtures.length} upcoming fixtures with ${allMatches.length} historical matches in universe.`);
    await yieldToLoop();
    if (options?.shouldCancel?.()) {
      return {
        predictedCount: 0,
        skippedCount: 0,
        melbetOddsCount: 0,
        highData90Count: 0,
        simplexNormalizedCount: 0,
        staleKeptCount: 0,
        thinDataPredictedCount: 0,
        skipReasons: {
          missingMetadata: 0,
          errors: 0,
          matchingMissCohort: 0,
          matchingMissNameVariant: 0,
        },
        fixtures: [],
        timing: { totalMs: Date.now() - recalcStartMs, engineCpuMs: 0, h2hWaitMs: 0, fixtures: 0 },
      };
    }

    let allStandingsTables: LeagueStandingTable[] | null = db.getAllLeagueStandingsTables();
    let standingsLookup: StandingsLookupIndex | null = this.buildStandingsLookup(allStandingsTables);
    let standingsStrengthIndex: StandingsStrengthIndex | null = ApexEngine.buildStandingsStrengthIndex(allStandingsTables);
    allStandingsTables = null;
    await yieldToLoop();

    // Enforce strict Volatility -> League Rules -> Platt Calibration -> Prediction ordering
    // Reuse precomputed Stage 4 artifacts when supplied to avoid running heavy synchronous passes twice.
    let volatilityRecords: LeagueVolatilityRecord[];
    let learnedLeagueRules: LeagueRuleProfile[];
    if (options?.precomputedVolatilityRecords && options?.precomputedLeagueRules) {
      volatilityRecords = options.precomputedVolatilityRecords;
      learnedLeagueRules = options.precomputedLeagueRules;
    } else {
      const fresh = this.ensureVolatilitiesAndRulesFresh(allMatches, settings);
      volatilityRecords = fresh.volatilityRecords;
      learnedLeagueRules = fresh.leagueRules;
      await yieldToLoop();
    }
    const volatilityLookup = buildLeagueVolatilityLookup(volatilityRecords);
    const leagueRuleLookup = buildLeagueRuleLookup(learnedLeagueRules);

    // Ensure an out-of-sample CalibrationProfile exists & stays fresh (<72h) for calibrated probabilities
    let activeCalProfile: CalibrationProfile | null;
    if (options?.precomputedCalibrationProfile !== undefined) {
      activeCalProfile = options.precomputedCalibrationProfile;
    } else {
      activeCalProfile = await this.ensureCalibrationProfileFreshAsync(allMatches, {
        quiet: false,
        shouldCancel: options?.shouldCancel,
      });
      await yieldToLoop();
    }

    // Single-slot causal Elo & league context caches (eliminates holding multiple 30k copies or 120+ league slices)
    const volForEloCache = new Map<string, number>();
    const volForElo = (div?: string, lName?: string) => {
      const k = `${div || ''}\u0000${lName || ''}`;
      let v = volForEloCache.get(k);
      if (v === undefined) {
        v = resolveLeagueVolatility(volatilityLookup, div, lName).volatilityCoefficient;
        volForEloCache.set(k, v);
      }
      return v;
    };
    let maxHistDateStr = '';
    for (let i = 0; i < allMatches.length; i++) {
      const d = allMatches[i].matchDate ? normalizeDateStr(allMatches[i].matchDate) : '';
      if (d && d > maxHistDateStr) maxHistDateStr = d;
    }

    let postHistoryEloMap: Map<string, number> | null = null;
    let activeEloDateKey = '';
    let activeEloMap: Map<string, number> | null = null;
    const getCausalEloForDate = async (targetDate?: string): Promise<Map<string, number>> => {
      const norm = targetDate ? normalizeDateStr(targetDate) : '';
      if (!norm || !maxHistDateStr || norm > maxHistDateStr) {
        if (!postHistoryEloMap) {
          activeEloMap = null;
          activeEloDateKey = '';
          postHistoryEloMap = ApexEngine.computeAugmentedEloRatings(allMatches, volForElo);
          await yieldToLoop();
        }
        return postHistoryEloMap;
      }
      if (activeEloMap && activeEloDateKey === norm) {
        return activeEloMap;
      }
      // Drop previous day's Elo map immediately before building the new one
      activeEloMap = null;
      const refMs = parseDateMsNoon(norm);
      activeEloMap = ApexEngine.computeAugmentedEloRatings(
        allMatches,
        volForElo,
        Number.isFinite(refMs) ? refMs : undefined,
        { beforeDateStr: norm }
      );
      activeEloDateKey = norm;
      await yieldToLoop();
      return activeEloMap;
    };

    const leagueCountCache = new Map<string, number>();
    let activeLeagueKey = '';
    let activeLeagueContext: HistoricalMatch[] = [];
    const getLeagueContext = (league?: string, leagueName?: string): HistoricalMatch[] => {
      const key = `${league || ''}::${leagueName || ''}`;
      if (key === activeLeagueKey) return activeLeagueContext;
      activeLeagueContext = getMatchesForLeague(allMatches, league, leagueName);
      activeLeagueKey = key;
      leagueCountCache.set(key, activeLeagueContext.length);
      return activeLeagueContext;
    };

    const fixtureStandingsCache = new Map<string, LeagueStandingTable | null>();

    let predictedCount = 0;
    let skippedCount = 0;
    let melbetOddsCount = 0;
    let highData90Count = 0;
    let simplexNormalizedCount = 0;
    let staleKeptCount = 0;
    let thinDataPredictedCount = 0;
    let processed = 0;
    const skipReasons = {
      missingMetadata: 0,
      errors: 0,
      /** Fix 8 — 0-depth teams whose history exists under another cohort
       * (cohort) or a variant name (nameVariant), per the diagnostics. */
      matchingMissCohort: 0,
      matchingMissNameVariant: 0,
    };
    // Fix 8 — per-run matching-miss diagnostics, keyed by team name.
    const matchMissDiagnostics = new Map<string, TeamHistoryMissDiagnosis>();
    const allEnriched: Fixture[] = [];
    const effectiveChunkSize = runtimeConstraints.isLowMemoryMode
      ? Math.max(10, Math.min(chunkSize, runtimeConstraints.workerChunkSize))
      : chunkSize;
    const yieldEveryMs = runtimeConstraints.isLowMemoryMode ? 20 : 35;

    await predictionsDb.init().catch(() => {});

    try {
      for (let i = 0; i < validFixtures.length; i += effectiveChunkSize) {
        if (options?.shouldCancel?.()) {
          loggerService.addLog({
            level: 'WARN',
            category: 'PREDICTION',
            source: 'ServerEngine',
            message: `Aborted chunked prediction calculation at ${processed}/${validFixtures.length} matches`,
          });
          break;
        }

        const chunk = validFixtures.slice(i, i + effectiveChunkSize);
        const chunkIds = chunk.map((f) => f.id);
        // Fix 6 (coverage 745/1495) — fixtures whose hydration tasks are
        // still queued must not lose their prediction on a gate failure or
        // a per-fixture error: the data hasn't arrived yet, it doesn't not
        // exist.
        const pendingHydrationIds = db.getFixturesWithPendingHydration(chunkIds);
        let chunkH2HMap = db.getBatchPredictionMeasurements(chunkIds);
        let chunkOddsMap = db.getBatchMatchOddsCache(chunkIds);
        let chunkScrapedMap = db.getBatchFlashscoreScrapedMatches(chunk, { includeJsonBlobs: false });

        const predictedChunk: Fixture[] = [];
        const unpredictedToUpdate: Fixture[] = [];
        const clearUpcomingPredictionIds: string[] = [];
        const skippedIds: string[] = [];
        // Fix 7 — first-strike keeps: existing fixtures whose stored
        // prediction is retained (marked stale, streak bumped) instead
        // of deleted; re-saved with the rest of the chunk below.
        const staleKeptFixtures: Fixture[] = [];
        // Lazily loaded on first gate failure in this chunk (only when a
        // fixture actually has an existing prediction to keep).
        let existingPredMap: Map<string, Fixture> | null = null;
        const newMeasurementsBatch: Array<{ fixtureId: string; h2h: HeadToHeadMeasurement }> = [];

        let sliceStartMs = Date.now();
        const todayBatchStr = getRelativeDateStr(0);

        for (let j = 0; j < chunk.length; j++) {
          if (options?.shouldCancel?.()) break;
          const f = chunk[j];
          const cleanId = cleanFixtureId(f.id);
          const hasExistingPred = Boolean((f as any)._hasExistingPrediction) || f.prediction !== undefined;

          try {
            const predH2H = f.prediction?.measurements?.h2h;
            let cachedH2H =
              chunkH2HMap.get(cleanId) ||
              chunkH2HMap.get(f.id) ||
              (isPopulatedH2HMeasurement(predH2H) ? predH2H! : null);

            const loopCompCtx: CompetitionContext = {
              div: f.league,
              leagueName: f.leagueName,
              stage: f.stage,
            };

            if (!cachedH2H) {
              const pairedH2H = db.getPredictionMeasurement(f.id, f.homeTeam, f.awayTeam, loopCompCtx);
              if (isPopulatedH2HMeasurement(pairedH2H)) {
                cachedH2H = pairedH2H;
                chunkH2HMap.set(cleanId, pairedH2H!);
              }
            }

            // Minimal-SQLite v5: no stored raw H2H feeds anymore. The
            // cached measurement above is the fast path; a miss goes to
            // the live fetch below (getMatchHeadToHead re-checks the
            // measurement cache, then fetches df_hh_1_* from Flashscore).
            if (!cachedH2H && !skipRemoteH2H) {
              try {
                // PHASE 1 COUNTERS: fetch/wait time for this fixture's
                // inline remote H2H (the serial Stage 4 wait).
                const h2hStartMs = performance.now();
                try {
                  cachedH2H = await flashscoreScraperService.getMatchHeadToHead(
                    f.id,
                    f.homeTeam,
                    f.awayTeam,
                    { div: f.league, leagueName: f.leagueName, stage: f.stage },
                    options?.counters
                  );
                } finally {
                  h2hWaitMs += performance.now() - h2hStartMs;
                }
                if (isPopulatedH2HMeasurement(cachedH2H)) {
                  chunkH2HMap.set(cleanId, cachedH2H!);
                } else {
                  cachedH2H = null;
                }
              } catch {}
            }

            const tacticalInput = {
              information: f.information,
              restDaysHome: f.restDaysHome,
              restDaysAway: f.restDaysAway,
              stage: f.stage,
            };

            const cachedMapOdds = chunkOddsMap.get(cleanId) || chunkOddsMap.get(f.id);
            const cachedOdds =
              cachedMapOdds?.provider === 'MELBET'
                ? cachedMapOdds
                : f.marketOdds?.provider === 'MELBET'
                ? f.marketOdds
                : undefined;
            const fWithOdds = cachedOdds ? { ...f, marketOdds: cachedOdds } : { ...f, marketOdds: undefined };

            const leagueHistoricalContext = getLeagueContext(f.league, f.leagueName);
            const normMatchDate = f.matchDate ? normalizeDateStr(f.matchDate) : '';
            const isPastEvalDate = Boolean(normMatchDate && todayBatchStr && normMatchDate < todayBatchStr);
            const standingsCacheKey = `${f.league || ''}::${f.leagueUrl || ''}::${f.homeTeam}::${f.awayTeam}`;
            let fixtureStandings = isPastEvalDate ? null : fixtureStandingsCache.get(standingsCacheKey);
            if (fixtureStandings === undefined && standingsLookup) {
              fixtureStandings = this.resolveStandingsForFixture(fWithOdds, standingsLookup);
              if (fixtureStandingsCache.size > 200) {
                fixtureStandingsCache.clear();
              }
              fixtureStandingsCache.set(standingsCacheKey, fixtureStandings);
            }
            const availability = this.calculateDataAvailability(fWithOdds, allMatches, cachedH2H, {
              leagueCountCache,
              standingsTable: fixtureStandings,
              quiet: true,
              matchMissDiagnostics,
            });

            // 70% gate removed (2026-12-31): every fixture with usable
            // team names is predicted. Fixtures below the former 0.70 bar
            // (including the old 0–1 hard floor) get extra shrinkage
            // toward the league average (flag-gated) and are capped at
            // LOW conviction in calculateMarkets. The only fixtures still
            // skipped are ones with no usable team names at all — there
            // is no match to predict (missingMetadata below).
            const missingMetaFields = new Set(availability.missingFields);
            const missingUsableTeams =
              missingMetaFields.has('homeTeam_info_unavailable') ||
              missingMetaFields.has('awayTeam_info_unavailable');
            const isThinDataPrediction =
              !missingUsableTeams && !availability.isEligible && thinDataEnabled;
            const thinDataShrinkage = isThinDataPrediction
              ? ServerEngine.thinDataShrinkageForDepth(availability.effectiveMinDepth)
              : 0;

            if (!missingUsableTeams) {
              const causalEloMap = await getCausalEloForDate(f.matchDate);
              if (options?.shouldCancel?.()) break;
              // PHASE 1 COUNTERS: engine CPU time for this fixture —
              // the synchronous predict call only (DB reads, H2H
              // waits and writes are outside the timer).
              const cpuStartMs = performance.now();
              const enriched = this.predictFixtureUnified(
                fWithOdds,
                allMatches,
                settings,
                cachedH2H,
                tacticalInput,
                chunkScrapedMap,
                leagueHistoricalContext,
                causalEloMap,
                fixtureStandings,
                volatilityLookup,
                isPastEvalDate ? null : standingsStrengthIndex,
                {
                  effectiveMinDepth: availability.effectiveMinDepth,
                  calibrationProfile: activeCalProfile,
                  leagueRuleLookup,
                  beforeDate: f.matchDate,
                  excludeFixtureId: f.id,
                  eloIsAlreadyCausal: true,
                  thinDataShrinkage: thinDataShrinkage > 0 ? thinDataShrinkage : undefined,
                }
              );
              engineCpuMs += performance.now() - cpuStartMs;
              if (enriched.prediction) {
                const pSum =
                  enriched.prediction.homeWinProb +
                  enriched.prediction.drawProb +
                  enriched.prediction.awayWinProb;
                if (!Number.isFinite(pSum) || pSum <= 0) {
                  enriched.prediction.homeWinProb = 0.34;
                  enriched.prediction.drawProb = 0.33;
                  enriched.prediction.awayWinProb = 0.33;
                  simplexNormalizedCount++;
                } else if (Math.abs(pSum - 1) > 0.02) {
                  enriched.prediction.homeWinProb = Number((enriched.prediction.homeWinProb / pSum).toFixed(4));
                  enriched.prediction.drawProb = Number((enriched.prediction.drawProb / pSum).toFixed(4));
                  enriched.prediction.awayWinProb = Number(
                    Math.max(0, 1 - enriched.prediction.homeWinProb - enriched.prediction.drawProb).toFixed(4)
                  );
                  simplexNormalizedCount++;
                }
              }
              if (cachedOdds) {
                enriched.marketOdds = cachedOdds;
                if (enriched.prediction) {
                  enriched.prediction.marketOdds = cachedOdds;
                }
              }
              if (cachedOdds || enriched.marketOdds?.provider === 'MELBET') {
                melbetOddsCount++;
              }
              if (typeof availability.score === 'number' && Number.isFinite(availability.score)) {
                enriched.completenessScore = availability.score;
                enriched.missingPillars = availability.missingFields;
                if (availability.score >= 0.9) {
                  highData90Count++;
                }
              }
              predictedChunk.push(enriched);
              if (collectFixtures) allEnriched.push(enriched);
              predictedCount++;
              if (isThinDataPrediction) thinDataPredictedCount++;
            } else {
              // 70% gate removed (2026-12-31): this branch now runs only
              // for fixtures with no usable team names — there is no
              // match to predict. Fix 7 still applies: such a fixture
              // keeps its existing prediction (marked stale, fail streak
              // +1) on the first consecutive failure; it is deleted only
              // on the second consecutive failure, or immediately once
              // the fixture is finished/cancelled or its match date is
              // > 7 days old. The streak lives on the stored prediction
              // record itself (prediction.gateFailStreak) and resets
              // whenever a fresh prediction is computed.
              let keptStaleFixture: Fixture | null = null;
              if (hasExistingPred) {
                const statusUp = String(f.status || 'SCHEDULED').toUpperCase();
                const isFinishedLike =
                  statusUp === 'FINISHED' ||
                  statusUp === 'FT' ||
                  statusUp === 'AET' ||
                  statusUp === 'AP' ||
                  statusUp === 'POSTPONED' ||
                  statusUp === 'CANCELLED' ||
                  statusUp === 'CANCELED' ||
                  statusUp === 'LIVE' ||
                  (f as any).match_state === 'completed';
                const agedOut =
                  isFinishedLike || (Boolean(normMatchDate) && normMatchDate < getRelativeDateStr(-7));
                if (!existingPredMap) {
                  existingPredMap = predictionsDb.getPredictionsByIds(chunkIds);
                }
                const existing = existingPredMap.get(f.id) ?? existingPredMap.get(cleanId);
                const prevStreak = existing?.prediction?.gateFailStreak ?? 0;
                // Fix 6 (coverage 745/1495) — a fixture whose hydration
                // tasks are still pending keeps its prediction even on a
                // 2nd consecutive metadata failure: it failed because its
                // data hasn't arrived yet. It does not burn its one
                // first-strike keep either — the streak only advances on
                // a real failure with no hydration pending.
                const hydrationPending =
                  pendingHydrationIds.has(f.id) || (cleanId ? pendingHydrationIds.has(cleanId) : false);
                if (!agedOut && existing?.prediction && (prevStreak < 1 || hydrationPending)) {
                  existing.prediction.stalePrediction = true;
                  if (prevStreak < 1) {
                    existing.prediction.gateFailStreak = prevStreak + 1;
                  }
                  staleKeptFixtures.push(existing);
                  keptStaleFixture = existing;
                  staleKeptCount++;
                } else {
                  clearUpcomingPredictionIds.push(f.id);
                }
              } else if (cachedOdds && !f.marketOdds) {
                unpredictedToUpdate.push({ ...fWithOdds, prediction: undefined });
              }
              if (collectFixtures) {
                allEnriched.push(
                  keptStaleFixture ? { ...keptStaleFixture } : { ...fWithOdds, prediction: undefined }
                );
              }
              // The only skip cause left is missing metadata (no usable
              // team names). Below-70% scores and missing team history
              // no longer skip anything — those fixtures are predicted
              // shrunk (see the thin-data path above).
              skipReasons.missingMetadata++;
              if (!keptStaleFixture) {
                skippedIds.push(f.id);
                skippedCount++;
              }
            }
          } catch (fixtureErr: any) {
            loggerService.addLog({
              level: 'WARN',
              category: 'PREDICTION',
              source: 'ServerEngine',
              message: `Skipped fixture ${f.id} (${f.homeTeam} vs ${f.awayTeam}) during prediction calculation: ${fixtureErr?.message || fixtureErr}`,
            });
            if (hasExistingPred) {
              // Fix 6 (coverage 745/1495) — never delete a prediction on a
              // per-fixture error while its hydration tasks are still
              // pending; leave it in place for the next run.
              const hydrationPending =
                pendingHydrationIds.has(f.id) || (cleanId ? pendingHydrationIds.has(cleanId) : false);
              if (!hydrationPending) {
                clearUpcomingPredictionIds.push(f.id);
              }
            }
            if (collectFixtures) {
              allEnriched.push({ ...f, prediction: undefined });
            }
            skipReasons.errors++;
            skippedIds.push(f.id);
            skippedCount++;
          }

          // Yield cooperatively during heavy CPU chunks so HTTP polling & healthchecks never stall on 1 vCPU
          if (Date.now() - sliceStartMs >= yieldEveryMs) {
            await yieldToLoop();
            sliceStartMs = Date.now();
          }
        }

        if (
          newMeasurementsBatch.length > 0 ||
          predictedChunk.length > 0 ||
          clearUpcomingPredictionIds.length > 0 ||
          unpredictedToUpdate.length > 0 ||
          staleKeptFixtures.length > 0 ||
          (skippedIds.length > 0 && !options?.alreadyClearedUpcoming)
        ) {
          try {
            const persistChunkTx = sqliteDb.transaction(() => {
              if (newMeasurementsBatch.length > 0) {
                db.savePredictionMeasurementsBatch(newMeasurementsBatch);
              }
              if (predictedChunk.length > 0) {
                db.saveUpcomingFixturesSync(predictedChunk, { skipPredictionRecovery: true });
                predictionsDb.savePredictionsSync(predictedChunk, { quiet: true });
              }
              if (staleKeptFixtures.length > 0) {
                // Fix 7 — re-save kept-stale predictions so the bumped
                // gateFailStreak / stalePrediction marker persists on
                // the stored prediction record.
                predictionsDb.savePredictionsSync(staleKeptFixtures, { quiet: true });
              }
              if (clearUpcomingPredictionIds.length > 0) {
                db.clearPredictionsOnUpcomingFixtures(clearUpcomingPredictionIds);
              }
              if (unpredictedToUpdate.length > 0) {
                db.saveUpcomingFixturesSync(unpredictedToUpdate, { skipPredictionRecovery: true });
              }
              if (skippedIds.length > 0 && !options?.alreadyClearedUpcoming) {
                predictionsDb.removePredictionsSync(skippedIds);
              }
            });
            persistChunkTx();
            await yieldToLoop();
            if (predictedChunk.length > 0) {
              valueEdgeDb.saveValueEdgeRecommendations(predictedChunk);
            }
          } catch (saveErr: any) {
            loggerService.addLog({
              level: 'ERROR',
              category: 'DATABASE',
              source: 'ServerEngine',
              message: `Failed to save prediction chunk (${predictedChunk.length} predicted): ${saveErr?.message}`,
            });
            console.error('[ServerEngine] Prediction chunk save error:', saveErr);
          }
        }

        chunkH2HMap.clear();
        chunkOddsMap.clear();
        chunkScrapedMap.clear();
        predictedChunk.length = 0;
        unpredictedToUpdate.length = 0;
        staleKeptFixtures.length = 0;
        newMeasurementsBatch.length = 0;

        processed += chunk.length;
        if (onProgress) {
          onProgress(processed, validFixtures.length, predictedCount, skippedCount);
        }

        // Yield to the Node.js event loop between chunks so HTTP polls remain instant
        await yieldToLoop();

        if (runtimeConstraints.isLowMemoryMode && (i / effectiveChunkSize) % 4 === 3 && typeof global.gc === 'function') {
          global.gc();
          await yieldToLoop();
        }
      }
    } finally {
      activeEloMap = null;
      postHistoryEloMap = null;
      activeLeagueContext = [];
      fixtureStandingsCache.clear();
      standingsLookup = null;
      standingsStrengthIndex = null;
      if (!collectFixtures || runtimeConstraints.isLowMemoryMode) {
        this.invalidateHistoricalUniverseCache();
        shrinkSqliteMemory(runtimeConstraints.isLowMemoryMode);
        if (typeof global.gc === 'function') {
          global.gc();
        }
      }
    }

    checkpointSqliteWal('PASSIVE');

    // Fix 8 — aggregate the per-team matching-miss diagnostics recorded
    // during the gate into run-level counters and a top-missed-names list.
    // Diagnostic only; the cohort guard is untouched.
    const topMatchingMisses: Array<{
      team: string;
      kind: 'cohort' | 'nameVariant';
      candidate: string;
      candidateCohort: string;
      candidateMatches: number;
    }> = [];
    for (const d of matchMissDiagnostics.values()) {
      if (d.cohortMismatches.length > 0) {
        skipReasons.matchingMissCohort++;
        const top = d.cohortMismatches[0];
        topMatchingMisses.push({
          team: d.teamName,
          kind: 'cohort',
          candidate: top.rawName,
          candidateCohort: top.cohort,
          candidateMatches: top.matchCount,
        });
      }
      if (d.nameVariantMisses.length > 0) {
        skipReasons.matchingMissNameVariant++;
        const top = d.nameVariantMisses[0];
        topMatchingMisses.push({
          team: d.teamName,
          kind: 'nameVariant',
          candidate: top.rawName,
          candidateCohort: top.cohort,
          candidateMatches: top.matchCount,
        });
      }
    }
    topMatchingMisses.sort((a, b) => b.candidateMatches - a.candidateMatches);
    const topMatchingMissesLogged = topMatchingMisses.slice(0, 10);
    if (topMatchingMissesLogged.length > 0) {
      console.warn(
        `[ServerEngine] Matching misses (diagnostic only, cohort guard intact): ${topMatchingMissesLogged
          .map((m) => `${m.team} (${m.kind} → ${m.candidate} [${m.candidateCohort}, ${m.candidateMatches} matches])`)
          .join('; ')}`
      );
    }

    const skipBreakdownParts: string[] = [];
    if (skipReasons.missingMetadata > 0) skipBreakdownParts.push(`${skipReasons.missingMetadata} missing metadata`);
    if (skipReasons.errors > 0) skipBreakdownParts.push(`${skipReasons.errors} errors`);
    const skipBreakdownText = skipBreakdownParts.length > 0 ? `: ${skipBreakdownParts.join(', ')}` : '';
    const staleKeptText = staleKeptCount > 0 ? `, ${staleKeptCount} kept stale (1st metadata fail)` : '';
    const thinDataText = thinDataPredictedCount > 0 ? `, ${thinDataPredictedCount} thin-data LOW` : '';

    loggerService.addLog({
      level: 'INFO',
      category: 'PREDICTION',
      source: 'ServerEngine',
      message: `All-market & combo prediction update completed for ${validFixtures.length} matches: ${predictedCount} predicted (${melbetOddsCount} w/ Melbet odds, ${highData90Count} >=90% data${thinDataText}), ${skippedCount} skipped${skipBreakdownText}${staleKeptText}`,
      details: {
        total: validFixtures.length,
        predictedCount,
        skippedCount,
        melbetOddsCount,
        highData90Count,
        simplexNormalizedCount,
        staleKeptCount,
        thinDataPredictedCount,
        skipReasons,
        matchingMisses: {
          cohort: skipReasons.matchingMissCohort,
          nameVariant: skipReasons.matchingMissNameVariant,
          top: topMatchingMissesLogged,
        },
      },
    });

    return {
      predictedCount,
      skippedCount,
      melbetOddsCount,
      highData90Count,
      simplexNormalizedCount,
      staleKeptCount,
      thinDataPredictedCount,
      skipReasons,
      fixtures: allEnriched,
      timing: {
        totalMs: Date.now() - recalcStartMs,
        engineCpuMs: Math.round(engineCpuMs),
        h2hWaitMs: Math.round(h2hWaitMs),
        fixtures: predictedCount + skippedCount,
      },
    };
  }

  private static calibrationBootstrapInFlight = false;

  /**
   * Non-blocking background bootstrap that populates league_volatility and
   * fits an out-of-sample CalibrationProfile whenever SQLite is enabled and either is missing.
   */
  public static scheduleCalibrationBootstrapIfNeeded(): void {
    if (this.calibrationBootstrapInFlight || !isSqliteEnabled()) return;
    const existingVol = db.getAllLeagueVolatilities();
    const existingCal = db.getCalibrationProfile() || getActiveCalibrationProfile();
    const existingRules = db.getAllLeagueRules();
    if (existingVol.length > 0 && existingCal && existingRules.length > 0) return;

    this.calibrationBootstrapInFlight = true;
    setTimeout(() => {
      (async () => {
        try {
          if (!isSqliteEnabled() || isMemoryPressured('soft')) return;
          const allMatches = this.getUnifiedHistoricalUniverse();
          if (allMatches.length < 50) return;

          const settings = db.getSettings() || { ...DEFAULT_ENGINE_SETTINGS };
          this.ensureVolatilitiesAndRulesFresh(allMatches, settings);
          await this.ensureCalibrationProfileFreshAsync(allMatches, { quiet: true });
        } catch (err: any) {
          console.warn('[ServerEngine] Background calibration bootstrap notice:', err?.message || err);
        } finally {
          this.calibrationBootstrapInFlight = false;
        }
      })();
    }, 1200);
  }

}
