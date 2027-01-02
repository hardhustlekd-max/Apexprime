import { cleanFixtureId, DEFAULT_ENGINE_SETTINGS, Fixture, LeagueCode, MarketKey, ScrapedMarketOdds } from '../core/types.js';
import { isMatchStarted, matchesDateFilter } from '../core/dateUtils.js';
import { foldLatinAccents, resolveTeamCohort, teamMatchScore } from '../core/feedParser.js';
import {
  classifyLeagueTier,
  cleanStr,
  compactLeagueName,
  extractCountryAndTitle,
  getLeagueAliases,
  isHardExcludedMatch,
  isSpecialOrFakeMatch,
  mapTournamentToLeagueCode,
  registerMelbetLeagues,
} from '../core/leagueMapper.js';
import { isDisallowedMarketKey } from '../core/marketEvaluator.js';
import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { valueEdgeDb } from '../core/valueEdgeDb.js';
import { ApexEngine } from '../core/poisson.js';
import { ServerEngine } from '../core/serverEngine.js';
import { getActiveCalibrationProfile } from '../core/calibration.js';
import { inferEffectiveMinDepthFromPrediction } from '../core/poissonMarkets.js';
import { resolveTierRuleFallback } from '../core/leagueRules.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { getLeaguePriority } from '../core/leaguePriority.js';
import { powerDevig2Way, powerDevig3Way, powerDevigOdds } from '../core/oddsMath.js';
import { formatErrorDetails, loggerService } from './loggerService.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import { sharedHostRateLimiter, HostDeferredError } from './hostRateLimiter.js';
import { recordVzipChampRow, type SyncCounters } from './syncCounters.js';

const ALLOWLISTED_MELBET_ORIGINS = [
  'https://melbet.com',
  'https://mel-bet.et',
] as const;

const MELBET_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://melbet.com/en/line/football',
};

// perf/free-tier: in low-memory mode Melbet caches live longer (fewer upstream
// fetches on a 1-vCPU container). Odds freshness is still guarded by
// getOddsTtlMsForFixture (live/soon fixtures re-fetch at 30 min); these TTLs
// only cover league listings, search results and game-id resolution.
const LISTING_CACHE_TTL_MS = runtimeConstraints.isLowMemoryMode ? 5 * 60 * 1000 : 3 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = runtimeConstraints.isLowMemoryMode ? 5 * 60 * 1000 : 2 * 60 * 1000;
const GAME_ID_CACHE_TTL_MS = runtimeConstraints.isLowMemoryMode ? 10 * 60 * 1000 : 5 * 60 * 1000;
// FULL SYNC SPEED — Q3 (2027-01-02): the game-match cache must hold a
// whole sync's resolutions. Lane 1 resolves ~1,000+ fixtures
// (positives + negatives both stored), but the old cap was 800 entries
// (150 in low-memory mode), so on Railway nearly every lane-1 negative
// was FIFO-evicted before the second odds pass ran and the
// honorNegativeGameCacheSinceMs fast-fail could never fire — pass 2
// re-paid the top-listing + up to 3 searches for each of them (~2–4
// min/sync). 2,000 entries hold a full sync with headroom in BOTH modes:
// each entry is one short key string + a 3-field object (~150–250 B),
// so the whole map is ~300–500 KB — negligible against the 320 MB heap
// budget, and the cap is about FIFO eviction inside the lane, not
// memory safety (trimIdleCaches clears the whole map on pressure
// anyway, and no trim runs between lane 1 and pass 2: the trims sit at
// the Step 2 / Step 3 boundaries in syncJobService). Negatives are NOT
// persisted to SQLite: the horizon is job-scoped by design (a later
// job's pass 2 only honours negatives from its own job start, and odds
// can appear as kickoff approaches), so persisted negatives would only
// help a same-job resume across a process restart — the in-process
// watchdog resume already keeps the map.
const GAME_MATCH_CACHE_MAX_ENTRIES = 2000;
const REQUEST_TIMEOUT_MS = 10_000; // research §1: per-request timeout 10–30 s (was 8.5 s on Railway)
const ORIGIN_BLOCK_COOLDOWN_MS = 2 * 60 * 1000;
const ORIGIN_SOFT_RATE_LIMIT_COOLDOWN_MS = 8 * 1000;
const ORIGIN_HARD_BLOCK_THRESHOLD = 3;
const ORIGIN_TRANSIENT_COOLDOWN_MS = 12 * 1000;

export interface MelbetFixtureLookup {
  matchId?: string;
  homeTeam: string;
  awayTeam: string;
  matchDate?: string;
  kickOffTime?: string;
  timestamp?: number;
  leagueName?: string;
  status?: string;
}

interface MelbetAlternateEvent {
  T?: number;
  P?: number;
  C?: number;
}

interface MelbetAlternateGroup {
  G?: number;
  ME?: MelbetAlternateEvent[];
}

interface MelbetGameSummary {
  I?: number;
  CI?: number;
  O1?: string;
  O1E?: string;
  O2?: string;
  O2E?: string;
  O1IMG?: string[];
  O2IMG?: string[];
  L?: string;
  LE?: string;
  CN?: string;
  S?: number;
  SI?: number;
  TG?: string;
  EC?: number;
  MIO?: { TSt?: string; Loc?: string };
  isLive?: boolean;
  E?: MelbetRawEvent[];
  // U1 (2027-01-02): alternate-lines array ([{G, ME:[{T,P,C}]}]) —
  // the ONLY source of DNB at P=0 and OVER/UNDER 4.5 in a listing
  // game. Slimming used to drop it entirely, so even cached games
  // could never supply those markets.
  AE?: MelbetAlternateGroup[];
}

interface MelbetChampSummary {
  LI?: number;
  L?: string;
  LE?: string;
  CN?: string;
  GC?: number;
}

function slimGameSummary(item: MelbetGameSummary, isLive: boolean): MelbetGameSummary {
  // U1 (2027-01-02): keep AE, slimmed to {G, ME:[{T,P,C}]} per group
  // (alternate lines only — no other per-event fields are read).
  // Dropping it here used to silently strip DNB-at-0 and OVER_45
  // from every cached listing game.
  const slimAE = Array.isArray(item.AE)
    ? item.AE.filter((g) => g && Array.isArray(g.ME) && g.ME.length > 0)
        .map((g) => ({
          G: g.G,
          ME: (g.ME as MelbetAlternateEvent[])
            .filter((ev) => ev && typeof ev.T === 'number')
            .map((ev) => ({ T: ev.T, P: ev.P, C: ev.C })),
        }))
        .filter((g) => g.ME.length > 0)
    : undefined;
  return {
    I: item.I,
    CI: item.CI,
    O1: item.O1,
    O1E: item.O1E,
    O2: item.O2,
    O2E: item.O2E,
    L: item.L,
    LE: item.LE,
    CN: item.CN,
    S: item.S,
    SI: item.SI,
    TG: item.TG,
    EC: item.EC,
    isLive,
    E: Array.isArray(item.E) ? item.E : undefined,
    AE: slimAE && slimAE.length > 0 ? slimAE : undefined,
  };
}

interface MelbetRawEvent {
  T?: number;
  C?: number;
  P?: number;
  G?: number;
}

interface MelbetMarketGroup {
  G?: number;
  E?: Array<MelbetRawEvent[] | MelbetRawEvent>;
}

const CYBER_OR_VIRTUAL_PATTERN = /\b(cyber|esports?|e-football|efootball|simulated|srl|virtual|3x3|4x4|5x5|short football|volta|fc\s*2[456])\b/i;
const NON_MATCH_CHAMPIONSHIP_PATTERN = /\b(cyber|esports?|e-football|efootball|simulated|srl|virtual|3x3|4x4|5x5|short football|volta|fc\s*2[456]|specials?|enhanced|daily specials?|alternative|corners?|yellow cards?|red cards?|bookings?|fouls?|shots?|offsides?|throw-ins?|penalties|statistics|stats|player|to score|outright|winner|top scorer|transfers?|fantasy)\b/i;
const MELBET_TEAM_LOGO_BASE = 'https://v2l.cdnsfree.com/sfiles/logo_teams/';

function isValidDecimalOdds(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 1.01 && val <= 1000;
}

function roundOdds(val: number): number {
  return Number(val.toFixed(3));
}

function approxEq(a: unknown, b: number, eps = 0.0004): boolean {
  return typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= eps;
}

function removeVig2Way(o1?: number, o2?: number): [number | undefined, number | undefined] {
  return powerDevig2Way(o1, o2);
}

function removeVig3Way(
  o1?: number,
  o2?: number,
  o3?: number
): [number | undefined, number | undefined, number | undefined] {
  return powerDevig3Way(o1, o2, o3);
}

function parseTargetTimestampSec(lookup: MelbetFixtureLookup): number | undefined {
  if (typeof lookup.timestamp === 'number' && Number.isFinite(lookup.timestamp) && lookup.timestamp > 1_000_000_000) {
    return lookup.timestamp > 10_000_000_000 ? Math.floor(lookup.timestamp / 1000) : Math.floor(lookup.timestamp);
  }
  if (lookup.matchDate && /^\d{4}-\d{2}-\d{2}$/.test(lookup.matchDate.trim())) {
    const timePart =
      lookup.kickOffTime && /^\d{1,2}:\d{2}$/.test(lookup.kickOffTime.trim())
        ? `${lookup.kickOffTime.trim().padStart(5, '0')}:00.000Z`
        : '12:00:00.000Z';
    const ms = Date.parse(`${lookup.matchDate.trim()}T${timePart}`);
    if (Number.isFinite(ms)) {
      return Math.floor(ms / 1000);
    }
  }
  return undefined;
}

function cleanSearchQuery(teamName: string): string {
  return String(teamName || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(FC|CF|SC|AC|AS|SK|FK|CD|CA|UD|US|SS|SV|VV|IF|BK|AIK|SL|NK|HNK|GNK|GD|AD)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickLongestToken(teamName: string): string {
  const tokens = cleanSearchQuery(teamName)
    .split(/\s+/)
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) return teamName.trim();
  return tokens.sort((a, b) => b.length - a.length)[0];
}

export interface ActiveMelbetLeague {
  champId: number;
  code: string;
  name: string;
  rawTitle: string;
  country: string;
  aliases: string[];
  /** U1 (2027-01-02): Melbet GC — games the champ is expected to
   * hold. The harvest uses it for the ~50-item truncation flag
   * (GC > 50 && VZip items >= 50), same rule as the ChampZip
   * fallback. Absent for leagues hydrated from older saved JSON. */
  expectedGames?: number;
}

/** U1 (2027-01-02): result of one harvestVzipOddsForFixtures run. */
export interface VzipHarvestResult {
  /** Champs whose VZip request returned data. */
  champsFetched: number;
  /** Champs whose VZip request failed (fixtures fall back). */
  champsFailed: number;
  /** Champs that tripped the ~50-item truncation flag. */
  champsTruncated: number;
  /** Fixtures that received harvested E+AE odds. */
  fixturesMatched: number;
  /** Harvest candidates (grouped to a champ, stale/missing odds)
   * that found no game — they go through the per-fixture path. */
  fixturesMissed: number;
  /** VZip requests actually made. */
  requests: number;
}

const ACTIVE_MELBET_LEAGUES_SETTING_KEY = 'active_melbet_leagues';
const ACTIVE_LEAGUES_CACHE_TTL_MS = 15 * 60 * 1000;

const AMBIGUOUS_BARE_LEAGUE_ALIASES = new Set<string>([
  'premier_league',
  'english_premier_league',
  'championship',
  'efl_championship',
  'english_championship',
  'la_liga',
  'laliga',
  'laliga2',
  'la_liga_2',
  'segunda_division',
  'bundesliga',
  '2_bundesliga',
  'german_bundesliga',
  'serie_a',
  'serie_b',
  'italian_serie_a',
  'ligue_1',
  'ligue_2',
  'french_ligue_1',
  'eredivisie',
  'dutch_eredivisie',
  'primeira_liga',
  'liga_portugal',
  'liga_portugal_2',
  'segunda_liga',
  'jupiler_pro_league',
  'jupiler_league',
  'belgian_pro_league',
  'super_lig',
  'superliga',
  'super_league',
  'premiership',
  'a_league',
  'fa_cup',
  'league_cup',
  'league_one',
  'league_two',
  'national_league',
  'first_division',
  '1st_division',
  'second_division',
  'division_1',
  'division_2',
  'primera_division',
  'challenge_league',
  'pro_league',
  'elite_one',
  'kings_cup',
  'super_cup',
]);

export class MelbetOddsService {
  private listingCache: { fetchedAt: number; games: MelbetGameSummary[] } | null = null;
  private listingPromise: Promise<MelbetGameSummary[]> | null = null;
  private upcomingSyncPromise: Promise<Fixture[]> | null = null;
  /**
   * Health of the last full Melbet upcoming scrape (scrapeUpcomingFixtures).
   * The Melbet availability gate reads this: a failed/outage scrape must
   * fall back to scraping all matches instead of trusting a partial or
   * stale slate. Set false at the start of every scrape run and only true
   * when the run meets the existing healthy-full-scrape bar.
   */
  private lastMelbetScrapeHealth: { healthy: boolean; at: number } = { healthy: false, at: 0 };

  public getLastMelbetScrapeHealth(): { healthy: boolean; at: number } {
    return this.lastMelbetScrapeHealth;
  }
  private searchCache = new Map<string, { fetchedAt: number; games: MelbetGameSummary[] }>();
  private inFlightSearches = new Map<string, Promise<MelbetGameSummary[]>>();
  private gameMatchCache = new Map<string, { resolvedAt: number; gameId: number | null; isLive: boolean }>();
  private preferredOriginIndex = 0;
  private originCooldownUntil: number[] = ALLOWLISTED_MELBET_ORIGINS.map(() => 0);
  private originHardBlockUntil: number[] = ALLOWLISTED_MELBET_ORIGINS.map(() => 0);
  private originConsecutiveBlocks: number[] = ALLOWLISTED_MELBET_ORIGINS.map(() => 0);
  private activeLeaguesCache: { fetchedAt: number; leagues: ActiveMelbetLeague[] } | null = null;
  private activeLeaguesPromise: Promise<ActiveMelbetLeague[]> | null = null;
  private melbetAliasSet = new Set<string>();
  private melbetCountryTitleSet = new Set<string>();
  private melbetGlobalTitleSet = new Set<string>();

  public trimIdleCaches(aggressive = false): void {
    this.listingCache = null;
    this.searchCache.clear();
    this.gameMatchCache.clear();
    if (aggressive) {
      this.activeLeaguesCache = null;
      this.melbetAliasSet.clear();
      this.melbetCountryTitleSet.clear();
      this.melbetGlobalTitleSet.clear();
    }
  }

  private rebuildActiveLeaguesIndex(leagues: ActiveMelbetLeague[]): void {
    const aliasSet = new Set<string>();
    const countryTitleSet = new Set<string>();
    const globalTitleSet = new Set<string>();

    const addSafeAlias = (val?: string) => {
      if (!val) return;
      const cleaned = cleanStr(val);
      if (cleaned && !AMBIGUOUS_BARE_LEAGUE_ALIASES.has(cleaned)) {
        aliasSet.add(cleaned);
      }
    };

    const addCodeAliases = (codeVal?: string) => {
      if (!codeVal) return;
      addSafeAlias(codeVal);
      for (const a of getLeagueAliases(codeVal)) {
        addSafeAlias(a);
      }
    };

    for (const item of leagues) {
      addCodeAliases(item.code);
      addSafeAlias(item.rawTitle);
      if (item.country && item.country !== 'International') {
        addSafeAlias(`${item.country}_${item.name}`);
      } else {
        addCodeAliases(item.name);
      }
      for (const a of item.aliases || []) {
        addSafeAlias(a);
      }

      const parsed = extractCountryAndTitle(item.rawTitle || item.name, item.country);
      const compactTitle = compactLeagueName(parsed.tournament);
      const compactCountry = cleanStr(parsed.country);
      if (compactTitle) {
        if (!compactCountry || compactCountry === 'international' || compactCountry === 'world' || compactCountry === 'europe') {
          globalTitleSet.add(compactTitle);
        } else {
          countryTitleSet.add(`${compactCountry}::${compactTitle}`);
        }
      }
    }

    this.melbetAliasSet = aliasSet;
    this.melbetCountryTitleSet = countryTitleSet;
    this.melbetGlobalTitleSet = globalTitleSet;
    registerMelbetLeagues(leagues);
  }

  private hydrateActiveLeaguesFromDbIfNeeded(): void {
    if (this.activeLeaguesCache && this.activeLeaguesCache.leagues.length > 0) {
      return;
    }
    if (!isSqliteEnabled()) return;
    const saved = db.getAppSettingJson<{ fetchedAt?: number; leagues?: ActiveMelbetLeague[] }>(
      ACTIVE_MELBET_LEAGUES_SETTING_KEY
    );
    if (saved && Array.isArray(saved.leagues) && saved.leagues.length > 0) {
      this.activeLeaguesCache = {
        fetchedAt: typeof saved.fetchedAt === 'number' ? saved.fetchedAt : 0,
        leagues: saved.leagues,
      };
      this.rebuildActiveLeaguesIndex(saved.leagues);
    }
  }

  public getCachedMelbetLeagues(): ActiveMelbetLeague[] {
    this.hydrateActiveLeaguesFromDbIfNeeded();
    return this.activeLeaguesCache?.leagues || [];
  }

  public hasActiveMelbetLeaguesLoaded(): boolean {
    this.hydrateActiveLeaguesFromDbIfNeeded();
    return Boolean(this.activeLeaguesCache && this.activeLeaguesCache.leagues.length > 0);
  }

  private buildActiveLeaguesFromRaw(rawList: MelbetChampSummary[]): ActiveMelbetLeague[] {
    const deduped = new Map<string, ActiveMelbetLeague>();
    for (const champ of rawList) {
      if (!champ || typeof champ.LI !== 'number' || champ.LI <= 0) continue;
      const rawTitle = String(champ.LE || champ.L || '').trim();
      const rawCountry = String(champ.CN || '').trim();
      if (!rawTitle) continue;

      const parsed = extractCountryAndTitle(rawTitle, rawCountry);
      if (
        NON_MATCH_CHAMPIONSHIP_PATTERN.test(rawTitle) ||
        CYBER_OR_VIRTUAL_PATTERN.test(rawTitle) ||
        isHardExcludedMatch(undefined, parsed.tournament, parsed.country, undefined, rawTitle)
      ) {
        continue;
      }

      const mapped = mapTournamentToLeagueCode(
        rawTitle,
        parsed.country === 'International' ? '' : parsed.country
      );
      const cleanCode = mapped.code;
      if (!cleanCode || cleanCode === 'all') continue;
      if (isHardExcludedMatch(cleanCode, mapped.name, parsed.country, undefined, rawTitle)) {
        continue;
      }

      const aliasSet = new Set<string>();
      const pushAlias = (val?: string) => {
        const c = cleanStr(val || '');
        if (c && !AMBIGUOUS_BARE_LEAGUE_ALIASES.has(c)) aliasSet.add(c);
      };
      pushAlias(cleanCode);
      pushAlias(rawTitle);
      pushAlias(`${parsed.country}_${parsed.tournament}`);
      for (const a of getLeagueAliases(cleanCode)) {
        pushAlias(a);
      }

      const key = cleanStr(cleanCode);
      const existing = deduped.get(key);
      if (existing) {
        for (const a of aliasSet) {
          if (!existing.aliases.includes(a)) existing.aliases.push(a);
        }
      } else {
        deduped.set(key, {
          champId: champ.LI,
          code: cleanCode,
          name: mapped.name,
          rawTitle,
          country: parsed.country,
          aliases: Array.from(aliasSet),
          expectedGames: typeof champ.GC === 'number' && champ.GC > 0 ? champ.GC : undefined,
        });
      }
    }
    return Array.from(deduped.values());
  }

  private hydrateActiveLeaguesFromRaw(rawList: MelbetChampSummary[]): ActiveMelbetLeague[] {
    const leagues = this.buildActiveLeaguesFromRaw(rawList);
    if (leagues.length > 0) {
      const fetchedAt = Date.now();
      this.activeLeaguesCache = { fetchedAt, leagues };
      this.rebuildActiveLeaguesIndex(leagues);
      if (isSqliteEnabled()) {
        db.setAppSettingJson(ACTIVE_MELBET_LEAGUES_SETTING_KEY, { fetchedAt, leagues });
      }
    }
    return leagues;
  }

  public async getActiveMelbetLeagues(options?: {
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<ActiveMelbetLeague[]> {
    this.hydrateActiveLeaguesFromDbIfNeeded();

    if (
      !options?.forceRefresh &&
      this.activeLeaguesCache &&
      this.activeLeaguesCache.leagues.length > 0 &&
      Date.now() - this.activeLeaguesCache.fetchedAt < ACTIVE_LEAGUES_CACHE_TTL_MS
    ) {
      return this.activeLeaguesCache.leagues;
    }

    if (!isScrapingEnabled()) {
      return this.activeLeaguesCache?.leagues || [];
    }

    if (this.activeLeaguesPromise) {
      return this.activeLeaguesPromise;
    }

    this.activeLeaguesPromise = (async () => {
      try {
        const { rawList } = await this.fetchAllChampionships(options?.signal);
        if (rawList.length === 0) {
          return this.activeLeaguesCache?.leagues || [];
        }
        return this.hydrateActiveLeaguesFromRaw(rawList);
      } finally {
        this.activeLeaguesPromise = null;
      }
    })();

    return this.activeLeaguesPromise;
  }

  public isLeagueOnMelbet(
    code?: string,
    leagueName?: string,
    country?: string,
    stage?: string
  ): boolean {
    this.hydrateActiveLeaguesFromDbIfNeeded();
    if (!this.activeLeaguesCache || this.activeLeaguesCache.leagues.length === 0) {
      return true;
    }

    const parsed = extractCountryAndTitle(String(leagueName || stage || ''), country);
    const hasSpecificCountry =
      Boolean(parsed.country) &&
      !['international', 'global', 'world'].includes(parsed.country.toLowerCase());

    const candidates: string[] = [];
    const addCandidate = (val?: string, expandAliases = false) => {
      if (!val) return;
      const c = cleanStr(val);
      if (c && !AMBIGUOUS_BARE_LEAGUE_ALIASES.has(c)) {
        candidates.push(c);
      }
      if (expandAliases) {
        for (const a of getLeagueAliases(val)) {
          const ca = cleanStr(a);
          if (ca && !AMBIGUOUS_BARE_LEAGUE_ALIASES.has(ca)) {
            candidates.push(ca);
          }
        }
      }
    };

    if (code) {
      addCandidate(code, true);
    }

    if (leagueName && !hasSpecificCountry) {
      addCandidate(leagueName, true);
    }

    if (parsed.tournament) {
      const mapped = mapTournamentToLeagueCode(
        parsed.tournament,
        hasSpecificCountry ? parsed.country : ''
      );
      addCandidate(mapped.code, true);
      if (hasSpecificCountry) {
        addCandidate(`${parsed.country}_${parsed.tournament}`, false);
      } else {
        addCandidate(mapped.name, true);
      }
    }

    for (const cand of candidates) {
      if (cand && this.melbetAliasSet.has(cand)) {
        return true;
      }
    }

    const compactTitle = compactLeagueName(parsed.tournament);
    const compactCountry = cleanStr(parsed.country);
    if (compactTitle) {
      if (hasSpecificCountry) {
        if (this.melbetCountryTitleSet.has(`${compactCountry}::${compactTitle}`)) {
          return true;
        }
      } else if (this.melbetGlobalTitleSet.has(compactTitle)) {
        return true;
      }
    }

    return false;
  }

  private async sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private areAllOriginsHardBlocked(minBufferMs = 12_000): boolean {
    const now = Date.now();
    return this.originHardBlockUntil.every((until) => until > now + minBufferMs);
  }

  private areAllOriginsCooling(minBufferMs = 15_000): boolean {
    const now = Date.now();
    return this.originCooldownUntil.every((until) => until > now + minBufferMs);
  }

  private getOrderedOriginIndices(): number[] {
    const now = Date.now();
    const indices = ALLOWLISTED_MELBET_ORIGINS.map((_, idx) => idx);
    return indices.sort((a, b) => {
      const aCooling = this.originCooldownUntil[a] > now ? 1 : 0;
      const bCooling = this.originCooldownUntil[b] > now ? 1 : 0;
      if (aCooling !== bCooling) return aCooling - bCooling;
      if (aCooling && bCooling && this.originCooldownUntil[a] !== this.originCooldownUntil[b]) {
        return this.originCooldownUntil[a] - this.originCooldownUntil[b];
      }
      if (a === this.preferredOriginIndex && b !== this.preferredOriginIndex) return -1;
      if (b === this.preferredOriginIndex && a !== this.preferredOriginIndex) return 1;
      return a - b;
    });
  }

  private async fetchMelbetJsonDetailed<T = any>(
    pathAndQuery: string,
    externalSignal?: AbortSignal
  ): Promise<{
    data: T | null;
    ok: boolean;
    status: number;
    rateLimited: boolean;
    transient: boolean;
  }> {
    if (!isScrapingEnabled() || externalSignal?.aborted) {
      return { data: null, ok: false, status: 0, rateLimited: false, transient: false };
    }
    if (!pathAndQuery.startsWith('/service-api/')) {
      throw new Error(`Invalid Melbet API path: ${pathAndQuery}`);
    }

    let lastStatus = 0;
    let sawRateLimit = false;
    let sawTransient = false;

    const orderedIndices = this.getOrderedOriginIndices();
    const nowStart = Date.now();
    let candidateIndices = orderedIndices.filter((idx) => this.originCooldownUntil[idx] <= nowStart);

    // If all origins are cooling, wait briefly for the soonest one instead of hammering
    // cooling mirrors and escalating soft rate-limits into 2-minute hard blocks.
    if (candidateIndices.length === 0) {
      const soonestIdx = orderedIndices[0];
      const waitMs = Math.max(0, this.originCooldownUntil[soonestIdx] - nowStart);
      if (waitMs > 0 && waitMs <= 12_000) {
        await this.sleepWithSignal(waitMs + Math.floor(Math.random() * 350), externalSignal);
        if (!isScrapingEnabled() || externalSignal?.aborted) {
          return { data: null, ok: false, status: 0, rateLimited: false, transient: false };
        }
        candidateIndices = [soonestIdx];
      } else {
        return {
          data: null,
          ok: false,
          status: 429,
          rateLimited: true,
          transient: true,
        };
      }
    }

    // Per-host pacing (hostRateLimiter): 1 req/s + jitter, concurrency 2
    // per Melbet origin hostname, whole-host pause on 429. When EVERY
    // candidate origin is deferred (Retry-After > 600 s) the deferral is
    // thrown so the calling lane stops instead of churning.
    const deferredErrors: HostDeferredError[] = [];

    for (const idx of candidateIndices) {
      if (!isScrapingEnabled() || externalSignal?.aborted) {
        return { data: null, ok: false, status: lastStatus, rateLimited: sawRateLimit, transient: sawTransient };
      }
      const origin = ALLOWLISTED_MELBET_ORIGINS[idx];
      const url = `${origin}${pathAndQuery}`;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onExternalAbort: (() => void) | null = null;
      let release: (() => void) | null = null;
      try {
        // Acquire the per-host pacing slot before emitting the request.
        // A deferred host throws here; the catch below moves on to the
        // next origin (a different hostname, not paused).
        release = await sharedHostRateLimiter.acquire(url, externalSignal);
        const controller = new AbortController();
        if (externalSignal) {
          onExternalAbort = () => controller.abort();
          if (externalSignal.aborted) {
            controller.abort();
            return { data: null, ok: false, status: 0, rateLimited: false, transient: false };
          }
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        const res = await fetch(url, {
          method: 'GET',
          headers: MELBET_HEADERS,
          signal: controller.signal,
        });
        if (!res.ok) {
          lastStatus = res.status;
          const now = Date.now();
          if (res.status === 403 || res.status === 429) {
            sawRateLimit = true;
            sawTransient = true;
            // Only escalate once per cooldown window so concurrent in-flight 429s don't trigger a false hard block.
            if (now >= this.originCooldownUntil[idx]) {
              this.originConsecutiveBlocks[idx] = (this.originConsecutiveBlocks[idx] || 0) + 1;
              const retryAfterHeader = res.headers.get('retry-after');
              const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
              // Per-host pacing: pause the WHOLE hostname in the shared
              // limiter too, so other workers stop hammering it. The raw
              // Retry-After is passed uncapped — a value > 600 s makes the
              // next acquire throw HostDeferredError (defer, don't sleep).
              if (res.status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
                sharedHostRateLimiter.noteRateLimited(url, retryAfterSec * 1000);
              } else if (res.status === 429) {
                sharedHostRateLimiter.noteRateLimited(url);
              }
              const headerCooldownMs =
                Number.isFinite(retryAfterSec) && retryAfterSec > 0
                  ? Math.min(ORIGIN_BLOCK_COOLDOWN_MS, Math.max(1000, retryAfterSec * 1000))
                  : 0;
              if (this.originConsecutiveBlocks[idx] >= ORIGIN_HARD_BLOCK_THRESHOLD) {
                const hardCooldown = headerCooldownMs || ORIGIN_BLOCK_COOLDOWN_MS;
                this.originCooldownUntil[idx] = now + hardCooldown;
                this.originHardBlockUntil[idx] = now + hardCooldown;
                loggerService.addLog({
                  level: 'ERROR',
                  category: 'SCRAPER',
                  source: 'MelbetOrigin',
                  message: `Melbet origin ${origin} hard-blocked (HTTP ${res.status}, cooldown ${Math.round(hardCooldown / 1000)}s)`,
                  details: { origin, status: res.status, pathAndQuery, consecutiveBlocks: this.originConsecutiveBlocks[idx] },
                });
              } else {
                const softCooldown =
                  headerCooldownMs ||
                  ORIGIN_SOFT_RATE_LIMIT_COOLDOWN_MS + Math.floor(Math.random() * 2000);
                this.originCooldownUntil[idx] = now + softCooldown;
                if (loggerService.isSyncVerboseMode()) {
                  loggerService.addLog({
                    level: 'WARN',
                    category: 'SCRAPER',
                    source: 'MelbetOrigin',
                    message: `Melbet origin ${origin} rate-limited (HTTP ${res.status}, cooldown ${Math.round(softCooldown / 1000)}s)`,
                    details: { origin, status: res.status, pathAndQuery, consecutiveBlocks: this.originConsecutiveBlocks[idx] },
                  });
                }
              }
            }
          } else if (res.status === 406) {
            if (loggerService.isSyncVerboseMode()) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'MelbetOrigin',
                message: `Melbet HTTP 406 rejection on ${origin}${pathAndQuery}`,
                details: { origin, status: 406, pathAndQuery },
              });
            }
            // Query-string / WAF rejection is non-transient; do not cool down the origin.
            return { data: null, ok: false, status: 406, rateLimited: false, transient: false };
          } else if (res.status >= 500) {
            sawTransient = true;
            this.originCooldownUntil[idx] = now + ORIGIN_TRANSIENT_COOLDOWN_MS;
            if (loggerService.isSyncVerboseMode()) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'MelbetOrigin',
                message: `Melbet upstream HTTP ${res.status} on ${origin}${pathAndQuery}`,
                details: { origin, status: res.status, pathAndQuery },
              });
            }
          }
          continue;
        }
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('json')) {
          lastStatus = res.status;
          sawTransient = true;
          this.originCooldownUntil[idx] = Date.now() + ORIGIN_TRANSIENT_COOLDOWN_MS;
          if (loggerService.isSyncVerboseMode()) {
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'MelbetOrigin',
              message: `Melbet non-JSON response (${contentType || 'unknown'}) on ${origin}${pathAndQuery}`,
              details: { origin, status: res.status, contentType, pathAndQuery },
            });
          }
          continue;
        }
        const json = (await res.json()) as T;
        if (json && typeof json === 'object') {
          this.preferredOriginIndex = idx;
          this.originCooldownUntil[idx] = 0;
          this.originHardBlockUntil[idx] = 0;
          this.originConsecutiveBlocks[idx] = 0;
          return { data: json, ok: true, status: res.status, rateLimited: false, transient: false };
        }
        lastStatus = res.status;
        sawTransient = true;
      } catch (fetchErr: any) {
        if (fetchErr instanceof HostDeferredError) {
          // This origin's host is deferred (Retry-After > 600 s). The
          // limiter already paused the host; record it and try the next
          // origin (a different hostname) without adding a transient
          // cooldown or logging per attempt.
          deferredErrors.push(fetchErr);
        } else if (!externalSignal?.aborted) {
          sawTransient = true;
          this.originCooldownUntil[idx] = Date.now() + ORIGIN_TRANSIENT_COOLDOWN_MS;
          if (loggerService.isSyncVerboseMode()) {
            const isTimeout = fetchErr?.name === 'AbortError' || String(fetchErr?.message || '').includes('aborted');
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'MelbetOrigin',
              message: `Melbet request ${isTimeout ? 'timed out' : 'failed'} on ${origin}${pathAndQuery}: ${fetchErr?.message || fetchErr}`,
              details: formatErrorDetails(fetchErr, { origin, pathAndQuery, isTimeout }),
            });
          }
        }
      } finally {
        if (release) {
          release();
          release = null;
        }
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (externalSignal && onExternalAbort) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }
    // Every candidate origin deferred: surface the deferral so the
    // calling lane stops instead of treating this as an ordinary failure.
    if (deferredErrors.length > 0 && deferredErrors.length >= candidateIndices.length) {
      throw deferredErrors[0]!;
    }
    return {
      data: null,
      ok: false,
      status: lastStatus,
      rateLimited: sawRateLimit,
      transient: sawTransient,
    };
  }

  private async fetchMelbetJson<T = any>(pathAndQuery: string, externalSignal?: AbortSignal): Promise<T | null> {
    const res = await this.fetchMelbetJsonDetailed<T>(pathAndQuery, externalSignal);
    return res.data;
  }

  private async getTopListingGames(signal?: AbortSignal): Promise<MelbetGameSummary[]> {
    if (!isScrapingEnabled() || signal?.aborted) return [];
    const now = Date.now();
    if (this.listingCache && now - this.listingCache.fetchedAt < LISTING_CACHE_TTL_MS) {
      return this.listingCache.games;
    }
    const awaitWithSignal = async (promise: Promise<MelbetGameSummary[]>): Promise<MelbetGameSummary[]> => {
      if (!signal) return promise;
      if (signal.aborted) return [];
      return await new Promise<MelbetGameSummary[]>((resolve) => {
        const onAbort = () => resolve([]);
        signal.addEventListener('abort', onAbort, { once: true });
        promise
          .then((res) => resolve(res))
          .catch(() => resolve([]))
          .finally(() => signal.removeEventListener('abort', onAbort));
      });
    };
    if (this.listingPromise) {
      return awaitWithSignal(this.listingPromise);
    }

    this.listingPromise = (async () => {
      try {
        const [lineRes, liveRes] = await Promise.all([
          this.fetchMelbetJson<{ Value?: MelbetGameSummary[] }>(
            '/service-api/LineFeed/Get1x2_VZip?sports=1&count=1000&lng=en&mode=4&getEmpty=true'
          ),
          this.fetchMelbetJson<{ Value?: MelbetGameSummary[] }>(
            '/service-api/LiveFeed/Get1x2_VZip?sports=1&count=500&lng=en&mode=4'
          ),
        ]);

        const games: MelbetGameSummary[] = [];
        const seen = new Set<number>();

        for (const item of liveRes?.Value || []) {
          if (item && typeof item.I === 'number' && !seen.has(item.I)) {
            seen.add(item.I);
            games.push(slimGameSummary(item, true));
          }
        }
        for (const item of lineRes?.Value || []) {
          if (item && typeof item.I === 'number' && !seen.has(item.I)) {
            seen.add(item.I);
            games.push(slimGameSummary(item, false));
          }
        }

        if (games.length > 0) {
          this.listingCache = { fetchedAt: Date.now(), games };
        }
        return games;
      } finally {
        this.listingPromise = null;
      }
    })();

    return awaitWithSignal(this.listingPromise);
  }

  private async searchMelbetGames(
    query: string,
    includeLive: boolean,
    signal?: AbortSignal
  ): Promise<MelbetGameSummary[]> {
    if (!isScrapingEnabled() || signal?.aborted) return [];
    const trimmed = query.trim();
    if (trimmed.length < 2) return [];
    const cacheKey = `${includeLive ? 'L' : 'P'}:${trimmed.toLowerCase()}`;
    const cached = this.searchCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < SEARCH_CACHE_TTL_MS) {
      return cached.games;
    }

    const existing = this.inFlightSearches.get(cacheKey);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const encoded = encodeURIComponent(trimmed);
        const requests: Array<Promise<{ Value?: MelbetGameSummary[] } | null>> = [
          this.fetchMelbetJson<{ Value?: MelbetGameSummary[] }>(
            `/service-api/LineFeed/Web_SearchZip?text=${encoded}&lng=en&sport=1`,
            signal
          ),
        ];
        if (includeLive) {
          requests.push(
            this.fetchMelbetJson<{ Value?: MelbetGameSummary[] }>(
              `/service-api/LiveFeed/Web_SearchZip?text=${encoded}&lng=en&sport=1`,
              signal
            )
          );
        }

        const responses = await Promise.all(requests);
        const merged: MelbetGameSummary[] = [];
        const seen = new Set<number>();

        // Index live first if requested so live matches prefer live feed
        if (includeLive && responses[1]?.Value) {
          for (const g of responses[1].Value) {
            if (g && typeof g.I === 'number' && g.SI === 1 && !seen.has(g.I)) {
              seen.add(g.I);
              merged.push(slimGameSummary(g, true));
            }
          }
        }
        if (responses[0]?.Value) {
          for (const g of responses[0].Value) {
            if (g && typeof g.I === 'number' && (g.SI === undefined || g.SI === 1) && !seen.has(g.I)) {
              seen.add(g.I);
              merged.push(slimGameSummary(g, false));
            }
          }
        }

        const maxSearchEntries = runtimeConstraints.isLowMemoryMode ? 60 : 250;
        if (this.searchCache.size >= maxSearchEntries) {
          const oldest = this.searchCache.keys().next().value;
          if (oldest !== undefined) this.searchCache.delete(oldest);
        }
        this.searchCache.set(cacheKey, { fetchedAt: Date.now(), games: merged });
        return merged;
      } finally {
        this.inFlightSearches.delete(cacheKey);
      }
    })();

    this.inFlightSearches.set(cacheKey, promise);
    return promise;
  }

  // U1 (2027-01-02): fast-ingest date guard — a listing game must be
  // within the same kickoff tolerance the resolver uses (12 h when a
  // kickoff time is known, else 24 h) or the fixture must not inherit
  // its odds. Without it, a same-pair fixture days apart (e.g. a
  // return leg next week) silently inherits today's odds from an
  // exact team-name match. Unknown times cannot be judged and pass,
  // as before.
  private isFastIngestDateCompatible(
    fixture: { matchDate?: string; kickOffTime?: string; timestamp?: number },
    game: MelbetGameSummary
  ): boolean {
    const targetTsSec = parseTargetTimestampSec({
      homeTeam: '',
      awayTeam: '',
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
    });
    if (!targetTsSec || typeof game.S !== 'number' || game.S <= 1_000_000_000) return true;
    const maxDiffSec = fixture.kickOffTime ? 12 * 3600 : 24 * 3600;
    return Math.abs(game.S - targetTsSec) <= maxDiffSec;
  }

  private scoreCandidate(
    lookup: MelbetFixtureLookup,
    cand: MelbetGameSummary,
    targetTsSec?: number
  ): number {
    if (!cand || typeof cand.I !== 'number') return -1;
    if (cand.SI !== undefined && cand.SI !== 1) return -1;
    // Skip sub-games (Corners, Shots, Player duels) that carry non-empty TG
    if (cand.TG && cand.TG.trim().length > 0) return -1;

    const candHome = String(cand.O1E || cand.O1 || '').trim();
    const candAway = String(cand.O2E || cand.O2 || '').trim();
    const candLeague = String(cand.LE || cand.L || '').trim();
    if (!candHome || !candAway) return -1;

    if (
      isSpecialOrFakeMatch(candHome, candAway) ||
      CYBER_OR_VIRTUAL_PATTERN.test(candLeague) ||
      CYBER_OR_VIRTUAL_PATTERN.test(candHome) ||
      CYBER_OR_VIRTUAL_PATTERN.test(candAway) ||
      isHardExcludedMatch(candLeague, candLeague, cand.CN, undefined, undefined, candHome, candAway)
    ) {
      return -1;
    }

    if (lookup.leagueName && candLeague) {
      const targetTier = classifyLeagueTier(undefined, lookup.leagueName);
      const candTier = classifyLeagueTier(undefined, candLeague);
      if (targetTier !== candTier) return -1;
    }

    if (
      resolveTeamCohort(lookup.homeTeam, lookup.leagueName) !== resolveTeamCohort(candHome, candLeague) ||
      resolveTeamCohort(lookup.awayTeam, lookup.leagueName) !== resolveTeamCohort(candAway, candLeague)
    ) {
      return -1;
    }

    const hScore = teamMatchScore(lookup.homeTeam, candHome);
    const aScore = teamMatchScore(lookup.awayTeam, candAway);
    if (hScore < 60 || aScore < 60) return -1;
    if (hScore + aScore < 145) return -1;

    let timeBonus = 0;
    if (targetTsSec && typeof cand.S === 'number' && cand.S > 1_000_000_000) {
      const diffSec = Math.abs(cand.S - targetTsSec);
      const maxDiffSec = lookup.kickOffTime ? 12 * 3600 : 24 * 3600;
      if (diffSec > maxDiffSec) return -1;
      timeBonus = diffSec <= 900 ? 40 : diffSec <= 3600 ? 25 : 10;
    }

    let leagueBonus = 0;
    if (lookup.leagueName && candLeague) {
      const targetL = lookup.leagueName.toLowerCase();
      const cL = candLeague.toLowerCase();
      if (cL.includes(targetL) || targetL.includes(cL)) {
        leagueBonus = 20;
      }
    }

    return hScore + aScore + timeBonus + leagueBonus + Math.min(20, Math.floor((cand.EC || 0) / 100));
  }

  private pickBestMatch(
    lookup: MelbetFixtureLookup,
    candidates: MelbetGameSummary[],
    targetTsSec?: number
  ): MelbetGameSummary | null {
    let best: MelbetGameSummary | null = null;
    let bestScore = -1;
    for (const cand of candidates) {
      const score = this.scoreCandidate(lookup, cand, targetTsSec);
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best;
  }

  private extractDirectMelbetGameId(matchId?: string): number | null {
    const raw = String(matchId || '').trim();
    if (!raw) return null;
    if (raw.startsWith('fs_') || raw.startsWith('hist_') || raw.startsWith('fs_hist_')) {
      return null;
    }
    const clean = cleanFixtureId(raw);
    if ((raw.startsWith('mb_') || /^\d{6,12}$/.test(clean)) && /^\d{5,12}$/.test(clean)) {
      const parsed = Number(clean);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
  }


  private async fetchAllChampionships(signal?: AbortSignal): Promise<{
    totalRaw: number;
    expectedTotalGames: number;
    championships: MelbetChampSummary[];
    rawList: MelbetChampSummary[];
  }> {
    let rawList: MelbetChampSummary[] = [];
    let expectedTotalGames = 0;
    // Retry discovery up to 3 times so a single timeout/429 never degrades the scrape to the 50-item featured feed.
    for (let attempt = 0; attempt < 3 && rawList.length === 0 && !signal?.aborted; attempt++) {
      if (attempt > 0) {
        await this.sleepWithSignal(400 * attempt + Math.floor(Math.random() * 200), signal);
      }
      // Prefer GetSportsShortZip because it includes CN (country name) for every championship.
      const shortRes = await this.fetchMelbetJsonDetailed<{
        Value?: Array<{ I?: number; N?: string; C?: number; L?: MelbetChampSummary[] }>;
      }>('/service-api/LineFeed/GetSportsShortZip?sports=1&lng=en&withCountries=true', signal);
      const football = Array.isArray(shortRes.data?.Value)
        ? shortRes.data.Value.find((s) => s?.I === 1 || String(s?.N || '').toLowerCase() === 'football')
        : undefined;

      const byId = new Map<number, MelbetChampSummary>();
      let sumGC = 0;
      if (football && Array.isArray(football.L) && football.L.length > 0) {
        expectedTotalGames = typeof football.C === 'number' && football.C > 0 ? football.C : 0;
        for (const c of football.L) {
          if (c && typeof c.LI === 'number' && c.LI > 0 && !byId.has(c.LI)) {
            byId.set(c.LI, c);
            sumGC += typeof c.GC === 'number' && c.GC > 0 ? c.GC : 0;
          }
        }
      }

      // Union with GetChampsZip if GetSportsShortZip failed, returned empty, or omitted games relative to football.C.
      if (byId.size === 0 || (expectedTotalGames > 0 && sumGC < expectedTotalGames)) {
        const champsRes = await this.fetchMelbetJsonDetailed<{ Value?: MelbetChampSummary[] }>(
          '/service-api/LineFeed/GetChampsZip?sport=1&lng=en',
          signal
        );
        if (Array.isArray(champsRes.data?.Value) && champsRes.data.Value.length > 0) {
          for (const c of champsRes.data.Value) {
            if (!c || typeof c.LI !== 'number' || c.LI <= 0) continue;
            const prev = byId.get(c.LI);
            if (!prev) {
              byId.set(c.LI, c);
            } else if (!prev.CN && c.CN) {
              byId.set(c.LI, { ...prev, CN: c.CN });
            }
          }
        }
      }

      if (byId.size > 0) {
        rawList = Array.from(byId.values());
        break;
      }
    }

    const seenIds = new Set<number>();
    const filtered: MelbetChampSummary[] = [];

    for (const champ of rawList) {
      if (!champ || typeof champ.LI !== 'number' || champ.LI <= 0) continue;
      if (seenIds.has(champ.LI)) continue;

      const title = String(champ.LE || champ.L || '').trim();
      const country = String(champ.CN || '').trim();
      if (!title) continue;
      if (
        NON_MATCH_CHAMPIONSHIP_PATTERN.test(title) ||
        CYBER_OR_VIRTUAL_PATTERN.test(title) ||
        isHardExcludedMatch(undefined, title, country || undefined, undefined, title)
      ) {
        continue;
      }

      seenIds.add(champ.LI);
      filtered.push(champ);
    }

    // Fetch largest championships first so major competitions are captured while origins are freshest.
    filtered.sort((a, b) => (b.GC || 0) - (a.GC || 0));

    return { totalRaw: rawList.length, expectedTotalGames, championships: filtered, rawList };
  }

  private async fetchAllGamesForChampionship(
    champ: MelbetChampSummary,
    signal?: AbortSignal,
    // PHASE 1 COUNTERS (2027-01-02, item 7): when provided, one
    // per-champ VZip-coverage row is recorded (upserted by champId,
    // so a retried champ leaves one row — the final attempt's).
    // Omitted by non-Full-Sync callers.
    counters?: SyncCounters
  ): Promise<{ games: MelbetGameSummary[]; usedChampZip: boolean; truncated?: boolean }> {
    const expectedCount = typeof champ.GC === 'number' ? champ.GC : 0;
    const champIdEncoded = encodeURIComponent(String(champ.LI));

    // Primary: GetChampZip returns the full un-truncated Value.G list (~46% smaller than Get1x2_VZip, zero TG prop subgames).
    const zipRes = await this.fetchMelbetJsonDetailed<{
      Value?: { G?: MelbetGameSummary[]; L?: string; LE?: string; CN?: string };
    }>(`/service-api/LineFeed/GetChampZip?champ=${champIdEncoded}&lng=en`, signal);

    const zipGames = Array.isArray(zipRes.data?.Value?.G) ? zipRes.data.Value.G : [];
    const fallbackLeague = zipRes.data?.Value?.LE || zipRes.data?.Value?.L || champ.LE || champ.L;
    const fallbackCountry = zipRes.data?.Value?.CN || champ.CN;

    if (zipRes.ok && (zipGames.length > 0 || expectedCount === 0)) {
      const enriched = zipGames.map((g) => ({
        ...g,
        L: g.L || fallbackLeague,
        LE: g.LE || fallbackLeague,
        CN: g.CN || fallbackCountry,
      }));
      recordVzipChampRow(counters, champ, enriched, true, false);
      return { games: enriched, usedChampZip: true, truncated: false };
    }

    // Fallback: Get1x2_VZip when GetChampZip failed or unexpectedly returned 0 games while GC > 0.
    const vzipRes = await this.fetchMelbetJsonDetailed<{ Value?: MelbetGameSummary[] }>(
      `/service-api/LineFeed/Get1x2_VZip?sports=1&champs=${champIdEncoded}&count=500&lng=en&mode=4&getEmpty=true`,
      signal
    );
    if (vzipRes.ok) {
      const vzipGames = Array.isArray(vzipRes.data?.Value) ? vzipRes.data.Value : [];
      const enriched = vzipGames.map((g) => ({
        ...g,
        L: g.L || fallbackLeague,
        LE: g.LE || fallbackLeague,
        CN: g.CN || fallbackCountry,
      }));
      recordVzipChampRow(counters, champ, enriched, false, expectedCount > 50 && vzipGames.length >= 50);
      return {
        games: enriched,
        usedChampZip: false,
        truncated: expectedCount > 50 && vzipGames.length >= 50,
      };
    }

    throw new Error(
      `Failed to fetch championship ${champ.LI} (${champ.LE || champ.L || 'unknown'}): GetChampZip=${zipRes.status}, Get1x2_VZip=${vzipRes.status}`
    );
  }

  /**
   * Scrapes ALL real football upcoming fixtures available across all Melbet championships
   * (no 7-day ceiling and no 50-game per-championship cap).
   * Strictly gated behind `manualFullSync: true` so no background or separate route can trigger it.
   */
  public async scrapeUpcomingFixtures(options?: {
    dateFilter?: string;
    forceRefresh?: boolean;
    horizonDays?: number;
    manualFullSync?: boolean;
    shouldStop?: () => boolean;
    signal?: AbortSignal;
    /** PHASE 1 COUNTERS (2027-01-02, item 7): when provided, one
     * per-champ VZip-coverage row is recorded per champ fetched.
     * Omitted by non-Full-Sync callers. */
    counters?: SyncCounters;
  }): Promise<Fixture[]> {
    const dateFilter = options?.dateFilter;
    const filterUpper = (dateFilter || '').trim().toUpperCase();

    if (!options?.manualFullSync || !isScrapingEnabled() || !isSqliteEnabled()) {
      return isSqliteEnabled() ? db.getUpcomingFixtures(undefined, dateFilter) : [];
    }

    const runMelbetUpcomingScrape = async (): Promise<Fixture[]> => {
      // A scrape in flight has not proven Melbet healthy yet; readers during
      // the run see unhealthy (conservative: availability gate falls back).
      this.lastMelbetScrapeHealth = { healthy: false, at: Date.now() };
      const explicitHorizonDays =
        typeof options?.horizonDays === 'number' && Number.isFinite(options.horizonDays) && options.horizonDays > 0
          ? options.horizonDays
          : null;
      const nowSec = Math.floor(Date.now() / 1000);
      const minKickoffSec = nowSec - 15 * 60;
      const maxKickoffSec = explicitHorizonDays ? nowSec + explicitHorizonDays * 86_400 + 3600 : Infinity;
      const sevenDayCutoffSec = nowSec + 7 * 86_400 + 3600;
      const isStopped = () =>
        Boolean(
          options?.signal?.aborted ||
            options?.shouldStop?.() ||
            !isScrapingEnabled() ||
            !isSqliteEnabled() ||
            this.areAllOriginsHardBlocked()
        );

      const scrapedFixtures: Fixture[] = [];
      const seenGameIds = new Set<number>();
      let rawGamesSeen = 0;
      let champZipExpanded = 0;
      let beyond7DaysCount = 0;
      const filteredCounts = {
        duplicate: 0,
        nonFootball: 0,
        propSubgame: 0,
        outOfWindow: 0,
        missingTeams: 0,
        excludedLeague: 0,
      };
      let minDate = '';
      let maxDate = '';

      const ingestGame = (g: MelbetGameSummary, champContext?: MelbetChampSummary) => {
        rawGamesSeen++;
        if (!g || typeof g.I !== 'number' || g.I <= 0) return;
        if (seenGameIds.has(g.I)) {
          filteredCounts.duplicate++;
          return;
        }
        if (g.SI !== undefined && g.SI !== 1) {
          filteredCounts.nonFootball++;
          return;
        }
        // Skip prop sub-games (e.g. "Duel between Players (Goals)") carrying non-empty TG
        if (g.TG && g.TG.trim().length > 0) {
          filteredCounts.propSubgame++;
          return;
        }
        if (typeof g.S !== 'number' || g.S < minKickoffSec || g.S > maxKickoffSec) {
          filteredCounts.outOfWindow++;
          return;
        }

        const homeTeam = String(g.O1E || g.O1 || '').trim();
        const awayTeam = String(g.O2E || g.O2 || '').trim();
        if (!homeTeam || !awayTeam) {
          filteredCounts.missingTeams++;
          return;
        }

        const rawLeague = String(g.LE || g.L || champContext?.LE || champContext?.L || '').trim();
        const rawCountry = String(g.CN || champContext?.CN || '').trim();
        if (
          isSpecialOrFakeMatch(homeTeam, awayTeam) ||
          !rawLeague ||
          NON_MATCH_CHAMPIONSHIP_PATTERN.test(rawLeague) ||
          CYBER_OR_VIRTUAL_PATTERN.test(rawLeague) ||
          CYBER_OR_VIRTUAL_PATTERN.test(homeTeam) ||
          CYBER_OR_VIRTUAL_PATTERN.test(awayTeam)
        ) {
          filteredCounts.excludedLeague++;
          return;
        }

        const { code, name } = mapTournamentToLeagueCode(rawLeague, rawCountry);
        if (
          isHardExcludedMatch(
            code,
            name,
            rawCountry || undefined,
            undefined,
            rawLeague,
            homeTeam,
            awayTeam
          )
        ) {
          filteredCounts.excludedLeague++;
          return;
        }

        seenGameIds.add(g.I);
        const dt = new Date(g.S * 1000);
        const matchDate = dt.toISOString().slice(0, 10);
        const kickOffTime = dt.toISOString().slice(11, 16);
        if (!minDate || matchDate < minDate) minDate = matchDate;
        if (!maxDate || matchDate > maxDate) maxDate = matchDate;
        if (g.S > sevenDayCutoffSec) beyond7DaysCount++;

        const homeImg = g.O1IMG?.[0];
        const awayImg = g.O2IMG?.[0];
        const homeBadge =
          homeImg && homeImg !== 'teamdefault.png' ? `${MELBET_TEAM_LOGO_BASE}${homeImg}` : undefined;
        const awayBadge =
          awayImg && awayImg !== 'teamdefault.png' ? `${MELBET_TEAM_LOGO_BASE}${awayImg}` : undefined;

        const information: Array<{ category: string; value: string }> = [
          { category: 'Source', value: 'Melbet Upcoming Feed' },
          ...(rawCountry ? [{ category: 'Country', value: rawCountry }] : []),
          { category: 'Competition', value: name },
        ];
        if (g.MIO?.Loc) {
          information.push({ category: 'Venue', value: String(g.MIO.Loc).trim() });
        }
        if (g.MIO?.TSt) {
          information.push({ category: 'Stage', value: String(g.MIO.TSt).trim() });
        }

        scrapedFixtures.push({
          id: `mb_${g.I}`,
          providerId: 'MELBET',
          league: code as LeagueCode,
          leagueName: name,
          matchDate,
          kickOffTime,
          timestamp: g.S,
          homeTeam,
          awayTeam,
          homeBadge,
          awayBadge,
          status: 'SCHEDULED',
          stage: g.MIO?.TSt ? `${rawLeague} - ${g.MIO.TSt}` : rawLeague,
          information,
          statistics: [],
        });
      };

      const {
        totalRaw: totalRawChamps,
        expectedTotalGames,
        championships: champs,
        rawList,
      } = await this.fetchAllChampionships(options?.signal).catch((champErr: any) => {
        if (loggerService.isSyncVerboseMode()) {
          loggerService.addLog({
            level: 'ERROR',
            category: 'SCRAPER',
            source: 'MelbetScraper',
            message: `Melbet fetchAllChampionships failed: ${champErr?.message || champErr}`,
            details: formatErrorDetails(champErr),
          });
        }
        return {
          totalRaw: 0,
          expectedTotalGames: 0,
          championships: [] as MelbetChampSummary[],
          rawList: [] as MelbetChampSummary[],
        };
      });

      // Hydrate activeLeaguesCache directly from the single discovery call (zero redundant requests).
      if (rawList.length > 0) {
        this.hydrateActiveLeaguesFromRaw(rawList);
      } else {
        this.hydrateActiveLeaguesFromDbIfNeeded();
      }

      const expectedEligibleGames = champs.reduce(
        (sum, c) => sum + (typeof c.GC === 'number' && c.GC > 0 ? c.GC : 0),
        0
      );

      let failedChamps = 0;
      let pass2Recovered = 0;
      let truncatedChamps = 0;
      const failedChampList: MelbetChampSummary[] = [];

      const fetchChampWithRetry = async (
        champ: MelbetChampSummary,
        maxAttempts: number
      ): Promise<boolean> => {
        let lastFallbackGames: MelbetGameSummary[] | null = null;
        for (let attempt = 0; attempt < maxAttempts && !isStopped(); attempt++) {
          try {
            const { games, usedChampZip, truncated } = await this.fetchAllGamesForChampionship(
              champ,
              options?.signal,
              options?.counters
            );
            if (truncated && attempt < maxAttempts - 1) {
              lastFallbackGames = games;
              await this.sleepWithSignal(
                350 * (attempt + 1) + Math.floor(Math.random() * 150),
                options?.signal
              );
              continue;
            }
            if (usedChampZip) champZipExpanded++;
            if (truncated) truncatedChamps++;
            for (const g of games) {
              ingestGame(g, champ);
            }
            return true;
          } catch (champFetchErr: any) {
            if (loggerService.isSyncVerboseMode() && attempt === maxAttempts - 1 && !isStopped()) {
              loggerService.addLog({
                level: 'WARN',
                category: 'SCRAPER',
                source: 'MelbetScraper',
                message: `Championship ${champ.LI} (${champ.L || 'unknown'}) failed after ${maxAttempts} attempts: ${champFetchErr?.message || champFetchErr}`,
                details: formatErrorDetails(champFetchErr, { champId: champ.LI, league: champ.L, expectedGames: champ.GC }),
              });
            }
            if (attempt < maxAttempts - 1 && !isStopped()) {
              await this.sleepWithSignal(
                350 * (attempt + 1) + Math.floor(Math.random() * 200),
                options?.signal
              );
            }
          }
        }
        if (lastFallbackGames && lastFallbackGames.length > 0) {
          truncatedChamps++;
          for (const g of lastFallbackGames) {
            ingestGame(g, champ);
          }
          return true;
        }
        return false;
      };

      if (champs.length > 0 && !isStopped()) {
        const poolConcurrency = runtimeConstraints.isLowMemoryMode ? 4 : 6;
        let nextIdx = 0;
        let processedChamps = 0;
        const worker = async () => {
          while (!isStopped()) {
            const idx = nextIdx++;
            if (idx >= champs.length) break;
            const champ = champs[idx];
            const ok = await fetchChampWithRetry(champ, 3);
            if (!ok) {
              failedChampList.push(champ);
            }
            processedChamps++;
            if (processedChamps % 20 === 0) {
              await new Promise((resolve) => setImmediate(resolve));
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(poolConcurrency, champs.length) }, () => worker())
        );

        // Pass 2 recovery scan at low concurrency for championships dropped by transient 429/timeout.
        if (failedChampList.length > 0 && !isStopped()) {
          await this.sleepWithSignal(1500, options?.signal);
          let retryIdx = 0;
          const remainingFailures: MelbetChampSummary[] = [];
          const retryWorker = async () => {
            while (!isStopped()) {
              const idx = retryIdx++;
              if (idx >= failedChampList.length) break;
              const champ = failedChampList[idx];
              const ok = await fetchChampWithRetry(champ, 2);
              if (ok) {
                pass2Recovered++;
              } else {
                remainingFailures.push(champ);
              }
            }
          };
          await Promise.all(
            Array.from({ length: Math.min(2, failedChampList.length) }, () => retryWorker())
          );
          failedChamps = remainingFailures.length;
        }
      } else if (champs.length === 0) {
        loggerService.addLog({
          level: 'WARN',
          category: 'DATA_FETCH',
          source: 'MelbetScraper',
          message: 'Melbet championship discovery returned 0 leagues after retries; falling back to featured feed without purging existing data.',
        });
      }

      // Supplement with top featured LineFeed listing (captures featured clashes even if a champ lagged)
      if (!isStopped()) {
        const featuredRes = await this.fetchMelbetJson<{ Value?: MelbetGameSummary[] }>(
          '/service-api/LineFeed/Get1x2_VZip?sports=1&count=1000&lng=en&mode=4&getEmpty=true',
          options?.signal
        ).catch(() => null);
        for (const g of featuredRes?.Value || []) {
          ingestGame(g);
        }
      }

      const isHealthyFullScrape =
        champs.length > 0 &&
        failedChamps < Math.max(1, Math.floor(champs.length * 0.25)) &&
        scrapedFixtures.length > 0;

      // Record scrape health (see getLastMelbetScrapeHealth). Nothing
      // gates on it any more: the Melbet availability gate was removed
      // from the Full Sync on 2026-12-31, so a healthy run no longer
      // purges non-Melbet leagues/fixtures from the database.
      this.lastMelbetScrapeHealth = { healthy: isHealthyFullScrape, at: Date.now() };

      if (scrapedFixtures.length > 0) {
        predictionsDb.syncMissingUpcomingPredictionsFromUpcomingTable();
        if (isHealthyFullScrape) {
          db.purgeUnstartedLegacyUpcomingFixtures();
        }
        await db.saveUpcomingFixtures(scrapedFixtures);

        const coverageRatio =
          expectedEligibleGames > 0
            ? Number((scrapedFixtures.length / expectedEligibleGames).toFixed(3))
            : null;

        loggerService.addLog({
          level: failedChamps > 0 ? 'WARN' : 'SUCCESS',
          category: 'DATA_FETCH',
          source: 'MelbetScraper',
          message: `Scraped ${scrapedFixtures.length} upcoming fixtures across ${champs.length - failedChamps}/${champs.length} eligible Melbet championships (${totalRawChamps} total, ${expectedEligibleGames} raw eligible items, ${minDate} to ${maxDate}, ${beyond7DaysCount} beyond 7 days${pass2Recovered > 0 ? `, ${pass2Recovered} recovered` : ''}${failedChamps > 0 ? `, ${failedChamps} failed` : ''})`,
          details: {
            count: scrapedFixtures.length,
            championshipsQueried: champs.length,
            ...(failedChamps > 0 ? { championshipsFailed: failedChamps } : {}),
            championshipsTotalRaw: totalRawChamps,
            expectedTotalGames,
            expectedEligibleGames,
            coverageRatio,
            champZipExpanded,
            pass2Recovered,
            truncatedChamps,
            rawGamesSeen,
            beyond7DaysCount,
            minDate,
            maxDate,
            filteredCounts,
            isHealthyFullScrape,
            horizon: explicitHorizonDays ? `${explicitHorizonDays}d` : 'all',
            dateFilter: dateFilter || 'All',
          },
        });

        return scrapedFixtures;
      }

      return db.getUpcomingFixtures();
    };

    if (!this.upcomingSyncPromise || options?.forceRefresh) {
      if (this.upcomingSyncPromise && options?.forceRefresh) {
        await this.upcomingSyncPromise.catch(() => []);
      }
      if (!this.upcomingSyncPromise) {
        this.upcomingSyncPromise = runMelbetUpcomingScrape().finally(() => {
          this.upcomingSyncPromise = null;
        });
      }
    }

    const allFixtures = await this.upcomingSyncPromise;
    if (dateFilter && filterUpper !== 'ALL') {
      return allFixtures.filter((f) => matchesDateFilter(f, dateFilter));
    }
    return allFixtures;
  }

  private async resolveMelbetGame(
    lookup: MelbetFixtureLookup,
    forceRefresh = false,
    signal?: AbortSignal,
    honorNegativeSinceMs?: number
  ): Promise<{ gameId: number; isLive: boolean } | null> {
    if (!isScrapingEnabled() || signal?.aborted) return null;

    // Step 0: Direct numeric Melbet game ID fast path (skips top listing & Web_SearchZip completely)
    const directId = this.extractDirectMelbetGameId(lookup.matchId);
    if (directId !== null) {
      return { gameId: directId, isLive: lookup.status === 'LIVE' };
    }

    if (!lookup.homeTeam || !lookup.awayTeam) return null;

    const matchCacheKey = `${lookup.matchId || ''}|${lookup.homeTeam.toLowerCase()}|${lookup.awayTeam.toLowerCase()}|${lookup.matchDate || ''}`;
    if (!forceRefresh) {
      const cached = this.gameMatchCache.get(matchCacheKey);
      if (cached && Date.now() - cached.resolvedAt < GAME_ID_CACHE_TTL_MS) {
        return cached.gameId ? { gameId: cached.gameId, isLive: cached.isLive } : null;
      }
    } else if (honorNegativeSinceMs !== undefined) {
      // Job-scoped negative horizon (Full Sync second odds pass,
      // 2026-12-31): a fixture lane 1 already proved absent from
      // Melbet during THIS job fails fast here with zero requests,
      // instead of re-paying the top-listing + up to 3 Web_SearchZip
      // cost for a conclusion that cannot have changed in minutes.
      // Only NEGATIVES are honoured: a positive entry is still
      // re-resolved under forceRefresh (game ids can rotate; odds
      // must refresh). A negative written by a transient 429 is also
      // honoured — the next sync's lane 1 re-proves it (it does not
      // pass the horizon), so nothing is permanently skipped.
      const cached = this.gameMatchCache.get(matchCacheKey);
      if (cached && !cached.gameId && cached.resolvedAt >= honorNegativeSinceMs) {
        return null;
      }
    }

    const targetTsSec = parseTargetTimestampSec(lookup);
    const includeLive =
      lookup.status === 'LIVE' ||
      Boolean(targetTsSec && Math.abs(Math.floor(Date.now() / 1000) - targetTsSec) <= 3 * 3600);

    // Step 1: Fast path against cached Get1x2_VZip top games
    const topGames = await this.getTopListingGames(signal);
    let matched = this.pickBestMatch(lookup, topGames, targetTsSec);

    // Step 2: Query Web_SearchZip with up to 3 deduplicated high-signal queries
    if (!matched && !signal?.aborted) {
      const cleanHome = foldLatinAccents(cleanSearchQuery(lookup.homeTeam)) || lookup.homeTeam.trim();
      const homeToken = foldLatinAccents(pickLongestToken(lookup.homeTeam));
      const cleanAway = foldLatinAccents(cleanSearchQuery(lookup.awayTeam)) || lookup.awayTeam.trim();
      const queries = Array.from(
        new Set([cleanHome, homeToken, cleanAway].filter((q) => q && q.length >= 3))
      ).slice(0, 3);

      for (const q of queries) {
        if (signal?.aborted || !isScrapingEnabled()) break;
        const searchResults = await this.searchMelbetGames(q, includeLive, signal);
        matched = this.pickBestMatch(lookup, searchResults, targetTsSec);
        if (matched) break;
      }
    }

    const maxMatchEntries = GAME_MATCH_CACHE_MAX_ENTRIES;
    if (this.gameMatchCache.size >= maxMatchEntries) {
      const oldest = this.gameMatchCache.keys().next().value;
      if (oldest !== undefined) this.gameMatchCache.delete(oldest);
    }

    if (!matched || typeof matched.I !== 'number') {
      this.gameMatchCache.set(matchCacheKey, { resolvedAt: Date.now(), gameId: null, isLive: false });
      return null;
    }

    const resolved = { gameId: matched.I, isLive: Boolean(matched.isLive) };
    this.gameMatchCache.set(matchCacheKey, {
      resolvedAt: Date.now(),
      gameId: resolved.gameId,
      isLive: resolved.isLive,
    });
    return resolved;
  }

  private parseGameZipToOdds(
    gameZipVal: any,
    melbetGameId: number
  ): ScrapedMarketOdds | null {
    const groups: MelbetMarketGroup[] = Array.isArray(gameZipVal?.GE) ? gameZipVal.GE : [];
    const summaryEvents: MelbetRawEvent[] = Array.isArray(gameZipVal?.E) ? gameZipVal.E : [];

    const marketOddsByKey: Partial<Record<MarketKey, number>> = {};
    const correctScores: Record<string, number> = {};

    const setMarket = (key: MarketKey, coeff: unknown) => {
      if (isDisallowedMarketKey(key)) return;
      if (!isValidDecimalOdds(coeff)) return;
      if (marketOddsByKey[key] === undefined) {
        marketOddsByKey[key] = roundOdds(coeff);
      }
    };

    const assignFromEvent = (groupId: number, ev: MelbetRawEvent) => {
      const t = ev?.T;
      const p = ev?.P;
      const c = ev?.C;
      if (typeof t !== 'number' || !isValidDecimalOdds(c)) return;

      switch (groupId) {
        case 1: {
          if (t === 1) setMarket('HOME_WIN', c);
          else if (t === 2) setMarket('DRAW', c);
          else if (t === 3) setMarket('AWAY_WIN', c);
          break;
        }
        case 8: {
          if (t === 4) setMarket('DOUBLE_CHANCE_1X', c);
          else if (t === 5) setMarket('DOUBLE_CHANCE_12', c);
          else if (t === 6) setMarket('DOUBLE_CHANCE_X2', c);
          break;
        }
        case 2: {
          const line = p ?? 0;
          if (t === 7) {
            if (approxEq(line, 0)) setMarket('DNB_HOME', c);
            else if (approxEq(line, -1.5)) setMarket('HANDICAP_HOME_MINUS_1', c);
          } else if (t === 8) {
            if (approxEq(line, 0)) setMarket('DNB_AWAY', c);
            else if (approxEq(line, -1.5)) setMarket('HANDICAP_AWAY_MINUS_1', c);
          }
          break;
        }
        case 27: {
          if (t === 424 && approxEq(p, -1)) setMarket('HANDICAP_HOME_MINUS_1', c);
          else if (t === 426 && approxEq(p, 1)) setMarket('HANDICAP_AWAY_MINUS_1', c);
          break;
        }
        case 17: {
          if (t === 9) {
            if (approxEq(p, 1.5)) setMarket('OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('OVER_25', c);
            else if (approxEq(p, 3.5)) setMarket('OVER_35', c);
            else if (approxEq(p, 4.5)) setMarket('OVER_45', c);
          } else if (t === 10) {
            if (approxEq(p, 1.5)) setMarket('UNDER_15', c);
            else if (approxEq(p, 2.5)) setMarket('UNDER_25', c);
            else if (approxEq(p, 3.5)) setMarket('UNDER_35', c);
            else if (approxEq(p, 4.5)) setMarket('UNDER_45', c);
          }
          break;
        }
        case 19: {
          if (t === 180) setMarket('BTTS_YES', c);
          else if (t === 181) setMarket('BTTS_NO', c);
          break;
        }
        case 15: {
          if (t === 11) {
            if (approxEq(p, 1.5)) setMarket('HOME_OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('HOME_OVER_25', c);
          } else if (t === 12) {
            if (approxEq(p, 0.5)) setMarket('AWAY_CLEAN_SHEET', c);
            else if (approxEq(p, 1.5)) setMarket('HOME_UNDER_15', c);
            else if (approxEq(p, 2.5)) setMarket('HOME_UNDER_25', c);
          }
          break;
        }
        case 62: {
          if (t === 13) {
            if (approxEq(p, 1.5)) setMarket('AWAY_OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('AWAY_OVER_25', c);
          } else if (t === 14) {
            if (approxEq(p, 0.5)) setMarket('HOME_CLEAN_SHEET', c);
            else if (approxEq(p, 1.5)) setMarket('AWAY_UNDER_15', c);
            else if (approxEq(p, 2.5)) setMarket('AWAY_UNDER_25', c);
          }
          break;
        }
        case 136: {
          if (t === 731) {
            const rawP = typeof p === 'number' && Number.isFinite(p) ? p : 0;
            const homeGoals = Math.floor(rawP + 1e-6);
            const awayGoals = Math.round((rawP - homeGoals) * 1000);
            if (homeGoals >= 0 && homeGoals <= 9 && awayGoals >= 0 && awayGoals <= 9) {
              const scoreKey = `${homeGoals}-${awayGoals}`;
              if (correctScores[scoreKey] === undefined) {
                correctScores[scoreKey] = roundOdds(c);
              }
            }
          }
          break;
        }
        case 2663: {
          if (t === 196) {
            if (approxEq(p, 2.5)) setMarket('COMBO_1_UNDER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_1_UNDER_35', c);
          } else if (t === 197) {
            if (approxEq(p, 1.5)) setMarket('COMBO_1_OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('COMBO_1_OVER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_1_OVER_35', c);
          } else if (t === 198) {
            if (approxEq(p, 2.5)) setMarket('COMBO_1X_UNDER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_1X_UNDER_35', c);
          } else if (t === 199) {
            if (approxEq(p, 1.5)) setMarket('COMBO_1X_OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('COMBO_1X_OVER_25', c);
          }
          break;
        }
        case 2665: {
          if (t === 191) {
            if (approxEq(p, 2.5)) setMarket('COMBO_2_UNDER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_2_UNDER_35', c);
          } else if (t === 192) {
            if (approxEq(p, 1.5)) setMarket('COMBO_2_OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('COMBO_2_OVER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_2_OVER_35', c);
          } else if (t === 193) {
            if (approxEq(p, 2.5)) setMarket('COMBO_X2_UNDER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_X2_UNDER_35', c);
          } else if (t === 194) {
            if (approxEq(p, 1.5)) setMarket('COMBO_X2_OVER_15', c);
            else if (approxEq(p, 2.5)) setMarket('COMBO_X2_OVER_25', c);
          }
          break;
        }
        case 2667: {
          if (t === 201 && approxEq(p, 2.5)) setMarket('COMBO_X_UNDER_25', c);
          else if (t === 203 && approxEq(p, 1.5)) setMarket('COMBO_X_OVER_15', c);
          break;
        }
        case 2851: {
          if (t === 2837) {
            if (approxEq(p, 2.5)) setMarket('COMBO_BTTS_OVER_25', c);
            else if (approxEq(p, 3.5)) setMarket('COMBO_BTTS_OVER_35', c);
          } else if (t === 2839 && approxEq(p, 3.5)) {
            setMarket('COMBO_BTTS_UNDER_35', c);
          } else if (t === 2840 && approxEq(p, 2.5)) {
            setMarket('COMBO_BTTS_NO_UNDER_25', c);
          }
          break;
        }
        case 2866: {
          if (t === 200) setMarket('HOME_WIN_TO_NIL', c);
          break;
        }
        case 2867: {
          if (t === 195) setMarket('AWAY_WIN_TO_NIL', c);
          break;
        }
        case 11212: {
          if (t === 15770) setMarket('COMBO_1_BTTS', c);
          else if (t === 15771) setMarket('COMBO_2_BTTS', c);
          else if (t === 15772) setMarket('COMBO_X_BTTS', c);
          break;
        }
        case 11412: {
          if (t === 16259) setMarket('COMBO_1X_BTTS', c);
          else if (t === 16258) setMarket('COMBO_12_BTTS', c);
          else if (t === 16260) setMarket('COMBO_X2_BTTS', c);
          break;
        }
        case 9939: {
          if (t === 4550) {
            if (approxEq(p, 1.003)) setMarket('MULTIGOALS_1_3', c);
            else if (approxEq(p, 2.004)) setMarket('MULTIGOALS_2_4', c);
            else if (approxEq(p, 2.005)) setMarket('MULTIGOALS_2_5', c);
          }
          break;
        }
        default:
          break;
      }
    };

    for (const group of groups) {
      const gId = group?.G;
      if (typeof gId !== 'number' || !Array.isArray(group.E)) continue;
      for (const row of group.E) {
        if (Array.isArray(row)) {
          for (const ev of row) assignFromEvent(gId, ev);
        } else if (row && typeof row === 'object') {
          assignFromEvent(gId, row as MelbetRawEvent);
        }
      }
    }

    // Fallback to top-level E summary array if GE omitted base groups
    for (const ev of summaryEvents) {
      if (typeof ev?.G === 'number') {
        assignFromEvent(ev.G, ev);
      }
    }

    // U1 (2027-01-02): alternate-lines array AE ([{G, ME:[{T,P,C}]}],
    // the listing form) carries markets E does not: DNB at P=0 and
    // OVER/UNDER 4.5, plus alternate handicap/total lines. Flatten it
    // into E-shaped events AFTER the E loop so E wins any conflicting
    // line (setMarket is first-wins) and harvested values are
    // identical to the GetGameZip values for the same fixture+market.
    const alternateGroups: unknown[] = Array.isArray(gameZipVal?.AE) ? gameZipVal.AE : [];
    for (const group of alternateGroups) {
      const g = group as { G?: unknown; ME?: unknown } | null | undefined;
      const gId = typeof g?.G === 'number' ? g.G : Number(g?.G);
      if (!Number.isFinite(gId)) continue;
      const meEvents: unknown[] = Array.isArray(g?.ME) ? (g.ME as unknown[]) : [];
      for (const row of meEvents) {
        if (Array.isArray(row)) {
          for (const ev of row) {
            if (ev && typeof ev === 'object') assignFromEvent(gId, ev as MelbetRawEvent);
          }
        } else if (row && typeof row === 'object') {
          assignFromEvent(gId, row as MelbetRawEvent);
        }
      }
    }

    const homeOdds = marketOddsByKey.HOME_WIN;
    const drawOdds = marketOddsByKey.DRAW;
    const awayOdds = marketOddsByKey.AWAY_WIN;
    const [homeImpliedProb, drawImpliedProb, awayImpliedProb] = removeVig3Way(homeOdds, drawOdds, awayOdds);

    const dc1XOdds = marketOddsByKey.DOUBLE_CHANCE_1X;
    const dc12Odds = marketOddsByKey.DOUBLE_CHANCE_12;
    const dcX2Odds = marketOddsByKey.DOUBLE_CHANCE_X2;

    let dc1XImpliedProb: number | undefined =
      homeImpliedProb !== undefined && drawImpliedProb !== undefined
        ? Number(Math.min(0.99, homeImpliedProb + drawImpliedProb).toFixed(4))
        : undefined;
    let dcX2ImpliedProb: number | undefined =
      awayImpliedProb !== undefined && drawImpliedProb !== undefined
        ? Number(Math.min(0.99, awayImpliedProb + drawImpliedProb).toFixed(4))
        : undefined;

    if ((dc1XImpliedProb === undefined || dcX2ImpliedProb === undefined) && dc1XOdds && dc12Odds && dcX2Odds) {
      // Complementary Double Chance implied probabilities sum to 2.0 (2*(H+D+A))
      const devig = powerDevigOdds([dc1XOdds, dc12Odds, dcX2Odds]);
      if (devig.every((v) => v > 0)) {
        // Each normalized share represents (pair / 2), so double back and clamp
        if (dc1XImpliedProb === undefined) dc1XImpliedProb = Number(Math.min(0.98, devig[0] * 2).toFixed(4));
        if (dcX2ImpliedProb === undefined) dcX2ImpliedProb = Number(Math.min(0.98, devig[2] * 2).toFixed(4));
      }
    }

    const over15Odds = marketOddsByKey.OVER_15;
    const under15Odds = marketOddsByKey.UNDER_15;
    const [over15ImpliedProb] = removeVig2Way(over15Odds, under15Odds);

    const over25Odds = marketOddsByKey.OVER_25;
    const under25Odds = marketOddsByKey.UNDER_25;
    const [over25ImpliedProb, under25ImpliedProb] = removeVig2Way(over25Odds, under25Odds);

    const over35Odds = marketOddsByKey.OVER_35;
    const under35Odds = marketOddsByKey.UNDER_35;
    const [over35ImpliedProb] = removeVig2Way(over35Odds, under35Odds);

    const bttsYesOdds = marketOddsByKey.BTTS_YES;
    const bttsNoOdds = marketOddsByKey.BTTS_NO;
    const [bttsYesImpliedProb, bttsNoImpliedProb] = removeVig2Way(bttsYesOdds, bttsNoOdds);

    const sortedScores = Object.entries(correctScores)
      .map(([score, odds]) => ({ score, odds, rawProb: 1 / odds }))
      .sort((a, b) => a.odds - b.odds);
    const csOverround = sortedScores.reduce((sum, x) => sum + x.rawProb, 0) || 1;
    const topCorrectScores = sortedScores.slice(0, 5).map((x) => ({
      score: x.score,
      odds: x.odds,
      impliedProb: Number((x.rawProb / csOverround).toFixed(4)),
    }));

    if (
      homeOdds === undefined &&
      awayOdds === undefined &&
      over25Odds === undefined &&
      bttsYesOdds === undefined &&
      Object.keys(marketOddsByKey).length === 0
    ) {
      return null;
    }

    return {
      provider: 'MELBET',
      fetchedAt: new Date().toISOString(),
      melbetGameId,
      homeOdds,
      drawOdds,
      awayOdds,
      homeImpliedProb,
      drawImpliedProb,
      awayImpliedProb,
      dc1XOdds,
      dc12Odds,
      dcX2Odds,
      dc1XImpliedProb,
      dcX2ImpliedProb,
      dnbHomeOdds: marketOddsByKey.DNB_HOME,
      dnbAwayOdds: marketOddsByKey.DNB_AWAY,
      over15Odds,
      under15Odds,
      over15ImpliedProb,
      over25Odds,
      under25Odds,
      over25ImpliedProb,
      under25ImpliedProb,
      over35Odds,
      under35Odds,
      over35ImpliedProb,
      over45Odds: marketOddsByKey.OVER_45,
      under45Odds: marketOddsByKey.UNDER_45,
      bttsYesOdds,
      bttsNoOdds,
      bttsYesImpliedProb,
      bttsNoImpliedProb,
      marketOddsByKey,
      correctScores: Object.keys(correctScores).length > 0 ? correctScores : undefined,
      topCorrectScores: topCorrectScores.length > 0 ? topCorrectScores : undefined,
      openingHomeOdds: homeOdds,
      openingDrawOdds: drawOdds,
      openingAwayOdds: awayOdds,
      openingOver25Odds: over25Odds,
      oddsUpdatedAt: new Date().toISOString(),
    };
  }

  async fetchAllMarketsForFixture(
    lookup: MelbetFixtureLookup,
    forceRefresh = false,
    signal?: AbortSignal,
    honorNegativeSinceMs?: number
  ): Promise<ScrapedMarketOdds | null> {
    if (!isScrapingEnabled() || signal?.aborted) return null;
    const directId = this.extractDirectMelbetGameId(lookup.matchId);
    const resolved = await this.resolveMelbetGame(lookup, forceRefresh, signal, honorNegativeSinceMs);
    if (!resolved || signal?.aborted) return null;

    const fetchGameZipById = async (gameId: number, preferLive: boolean) => {
      const primaryType = preferLive ? 'LiveFeed' : 'LineFeed';
      const primaryPath =
        `/service-api/${primaryType}/GetGameZip?id=${encodeURIComponent(String(gameId))}` +
        `&lng=en&cfview=0&isSubGames=true&GroupEvents=true&allEventsGroupSubGames=true&countevents=2500`;
      let resp = await this.fetchMelbetJson<{ Value?: any }>(primaryPath, signal);
      if (!resp?.Value?.GE && !signal?.aborted) {
        const altType = preferLive ? 'LineFeed' : 'LiveFeed';
        const altPath =
          `/service-api/${altType}/GetGameZip?id=${encodeURIComponent(String(gameId))}` +
          `&lng=en&cfview=0&isSubGames=true&GroupEvents=true&allEventsGroupSubGames=true&countevents=2500`;
        resp = await this.fetchMelbetJson<{ Value?: any }>(altPath, signal);
      }
      return resp;
    };

    let activeGameId = resolved.gameId;
    let gz = await fetchGameZipById(activeGameId, resolved.isLive);

    // Fallback to team-name resolution if direct mb_ game ID rotated or expired on upstream
    if (!gz?.Value?.GE && directId !== null && !signal?.aborted && lookup.homeTeam && lookup.awayTeam) {
      const fallbackResolved = await this.resolveMelbetGame(
        { ...lookup, matchId: undefined },
        true,
        signal,
        honorNegativeSinceMs
      );
      if (fallbackResolved && fallbackResolved.gameId !== activeGameId && !signal?.aborted) {
        activeGameId = fallbackResolved.gameId;
        gz = await fetchGameZipById(activeGameId, fallbackResolved.isLive);
      }
    }

    if (!gz?.Value) return null;
    return this.parseGameZipToOdds(gz.Value, activeGameId);
  }

  public getOddsTtlMsForFixture(info?: {
    matchDate?: string;
    kickOffTime?: string;
    timestamp?: number;
    status?: string;
  }): number {
    if (info?.status === 'LIVE') {
      return 30 * 60_000;
    }
    let kickoffMs: number | null = null;
    if (info?.timestamp && Number.isFinite(info.timestamp) && info.timestamp > 0) {
      kickoffMs = info.timestamp > 1e11 ? info.timestamp : info.timestamp * 1000;
    } else if (info?.matchDate && /^\d{4}-\d{2}-\d{2}/.test(info.matchDate)) {
      const timeStr = info.kickOffTime && /^\d{1,2}:\d{2}/.test(info.kickOffTime)
        ? `${info.kickOffTime.padStart(5, '0')}:00.000Z`
        : '12:00:00.000Z';
      const parsed = Date.parse(`${info.matchDate.slice(0, 10)}T${timeStr}`);
      if (Number.isFinite(parsed)) kickoffMs = parsed;
    }

    if (kickoffMs === null) {
      return 2 * 60 * 60_000;
    }
    const msUntilKickoff = kickoffMs - Date.now();
    if (msUntilKickoff < 6 * 60 * 60_000) {
      return 30 * 60_000;
    }
    if (msUntilKickoff < 24 * 60 * 60_000) {
      return 2 * 60 * 60_000;
    }
    return 6 * 60 * 60_000;
  }

  public isCachedOddsExpired(
    cached: ScrapedMarketOdds | null | undefined,
    fixtureInfo?: { matchDate?: string; kickOffTime?: string; timestamp?: number; status?: string }
  ): boolean {
    if (!cached || cached.provider !== 'MELBET') return true;
    const rawTs = cached.oddsUpdatedAt || cached.fetchedAt;
    const fetchedMs = rawTs ? Date.parse(rawTs) : NaN;
    if (!Number.isFinite(fetchedMs)) return true;
    const ttlMs = this.getOddsTtlMsForFixture(fixtureInfo);
    return Date.now() - fetchedMs >= ttlMs;
  }

  /**
   * Fetches all-markets decimal odds for a match from Melbet's pre-match/live API,
   * computes vig-removed market-implied probabilities, and persists results in SQLite.
   */
  async fetchMatchOdds(
    matchId: string,
    options?: {
      homeTeam?: string;
      awayTeam?: string;
      matchDate?: string;
      kickOffTime?: string;
      timestamp?: number;
      leagueName?: string;
      status?: string;
      forceRefresh?: boolean;
      skipDbSave?: boolean;
      signal?: AbortSignal;
      /** Job-scoped negative game-match horizon (epoch ms): fail fast
       * with zero requests when lane 1 proved this fixture absent
       * from Melbet after this time. Only the second odds pass sets
       * it; every other caller re-proves as before. */
      honorNegativeGameCacheSinceMs?: number;
    }
  ): Promise<ScrapedMarketOdds | null> {
    const rawId = String(matchId || '').trim();
    const cleanId = cleanFixtureId(rawId);
    if (!cleanId) return null;
    if (!isSqliteEnabled() && !isScrapingEnabled()) return null;

    if (isSqliteEnabled() && !options?.forceRefresh) {
      const cached = db.getMatchOddsCache(cleanId);
      if (
        cached &&
        cached.provider === 'MELBET' &&
        (cached.homeOdds || cached.over25Odds || (cached.marketOddsByKey && Object.keys(cached.marketOddsByKey).length > 0)) &&
        !this.isCachedOddsExpired(cached, {
          matchDate: options?.matchDate,
          kickOffTime: options?.kickOffTime,
          timestamp: options?.timestamp,
          status: options?.status,
        })
      ) {
        return cached;
      }
    }

    if (!isScrapingEnabled()) {
      if (!isSqliteEnabled()) return null;
      const fallbackCached = db.getMatchOddsCache(cleanId);
      return fallbackCached && fallbackCached.provider === 'MELBET' ? fallbackCached : null;
    }

    try {
      let homeTeam = options?.homeTeam;
      let awayTeam = options?.awayTeam;
      let matchDate = options?.matchDate;
      let kickOffTime = options?.kickOffTime;
      let timestamp = options?.timestamp;
      let leagueName = options?.leagueName;
      let status = options?.status;

      if (isSqliteEnabled() && (!homeTeam || !awayTeam)) {
        const dbFixture = db.getFixtureById(rawId) || db.getFixtureById(cleanId);
        if (dbFixture) {
          homeTeam = homeTeam || dbFixture.homeTeam;
          awayTeam = awayTeam || dbFixture.awayTeam;
          matchDate = matchDate || dbFixture.matchDate;
          kickOffTime = kickOffTime || dbFixture.kickOffTime;
          timestamp = timestamp || dbFixture.timestamp;
          leagueName = leagueName || dbFixture.leagueName || dbFixture.league;
          status = status || dbFixture.status;
        }
      }

      if (isSqliteEnabled() && (!homeTeam || !awayTeam)) {
        const scrapedRow = db.getFlashscoreScrapedMatchById(cleanId);
        if (scrapedRow) {
          homeTeam = homeTeam || scrapedRow.home?.name;
          awayTeam = awayTeam || scrapedRow.away?.name;
          leagueName = leagueName || scrapedRow.leagueName || scrapedRow.stage;
          status = status || scrapedRow.status;
          if (!matchDate && scrapedRow.date) {
            matchDate = scrapedRow.date.slice(0, 10);
          }
          if (!kickOffTime && scrapedRow.date && scrapedRow.date.length > 10) {
            kickOffTime = scrapedRow.date.slice(11, 16);
          }
        }
      }

      const hasDirectMelbetId = this.extractDirectMelbetGameId(rawId) !== null;
      if (!hasDirectMelbetId && (!homeTeam || !awayTeam)) {
        return null;
      }

      // perf/free-tier: timing log for the Melbet upstream fetch (cache hits
      // return earlier in this method and are not logged).
      const melbetFetchStartedAt = Date.now();
      const result = await this.fetchAllMarketsForFixture(
        {
          matchId: rawId,
          homeTeam: homeTeam || '',
          awayTeam: awayTeam || '',
          matchDate,
          kickOffTime,
          timestamp,
          leagueName,
          status,
        },
        Boolean(options?.forceRefresh),
        options?.signal,
        options?.honorNegativeGameCacheSinceMs
      );
      console.log(
        `[Perf] melbet odds fetch: ${cleanId} ${result ? 'ok' : 'empty'} in ${Date.now() - melbetFetchStartedAt}ms`
      );

      if (!result) return null;

      if (isSqliteEnabled() && !options?.skipDbSave) {
        const mergedOdds = db.saveMatchOddsCache(cleanId, result) || result;
        this.syncUpdatedOddsToPredictions([{ cleanId, mergedOdds }]);
        return mergedOdds;
      }

      return result;
    } catch (err) {
      // A HostDeferredError is not an ordinary fetch failure: the host
      // demanded a > 600 s pause, so let it propagate — the prefetch
      // worker stops the lane on it instead of churning.
      if (err instanceof HostDeferredError) throw err;
      return null;
    }
  }

  private syncUpdatedOddsToPredictions(
    entries: Array<{ cleanId: string; mergedOdds: ScrapedMarketOdds; candidateFixture?: Fixture }>
  ): void {
    if (!isSqliteEnabled() || entries.length === 0) return;
    try {
      const activeSettings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
      const fixturesToResyncPredictions: Fixture[] = [];
      const fixturesToSaveValueEdge: Fixture[] = [];

      const shouldFullRepredict = (
        prevOdds: ScrapedMarketOdds | undefined,
        nextOdds: ScrapedMarketOdds
      ): boolean => {
        if (!prevOdds || prevOdds.provider !== 'MELBET') return true;
        const fields: Array<keyof ScrapedMarketOdds> = [
          'homeOdds',
          'drawOdds',
          'awayOdds',
          'over15Odds',
          'under15Odds',
          'over25Odds',
          'under25Odds',
          'over35Odds',
          'under35Odds',
          'bttsYesOdds',
          'bttsNoOdds',
        ];
        for (const fKey of fields) {
          const prevVal = Number(prevOdds[fKey]);
          const nextVal = Number(nextOdds[fKey]);
          const hasPrev = Number.isFinite(prevVal) && prevVal > 1.01;
          const hasNext = Number.isFinite(nextVal) && nextVal > 1.01;
          if (!hasPrev && hasNext) return true;
          if (hasPrev && hasNext && Math.abs(1 / nextVal - 1 / prevVal) >= 0.025) {
            return true;
          }
        }
        return false;
      };

      let cachedUniverse: ReturnType<typeof ServerEngine.getUnifiedHistoricalUniverse> | null = null;
      let cachedOddsCalProfile: ReturnType<typeof getActiveCalibrationProfile> | undefined;

      for (const entry of entries) {
        const target = entry.candidateFixture;
        const predictedFixture = predictionsDb.getPredictionById(entry.cleanId);
        const baseFixture = target?.prediction ? target : predictedFixture;

        if (baseFixture && baseFixture.prediction) {
          const statusUpper = String(baseFixture.status || 'SCHEDULED').toUpperCase();
          const isImmutableStatus =
            statusUpper === 'FINISHED' ||
            statusUpper === 'FT' ||
            statusUpper === 'AET' ||
            statusUpper === 'AP' ||
            statusUpper === 'LIVE' ||
            statusUpper === 'POSTPONED' ||
            statusUpper === 'CANCELLED' ||
            statusUpper === 'CANCELED' ||
            (baseFixture as any).match_state === 'completed' ||
            isMatchStarted(baseFixture);

          if (!isImmutableStatus) {
            const prevPredOdds = baseFixture.prediction.marketOdds || baseFixture.marketOdds;
            const effectiveMinDepth = inferEffectiveMinDepthFromPrediction(
              baseFixture.prediction,
              baseFixture.mostLikelyOutcome
            );

            let syncedFixture: Fixture | null = null;
            if (shouldFullRepredict(prevPredOdds, entry.mergedOdds)) {
              try {
                if (!cachedUniverse) {
                  cachedUniverse = ServerEngine.getUnifiedHistoricalUniverse();
                  ServerEngine.ensureCalibrationProfileFresh(cachedUniverse, { quiet: true });
                  cachedOddsCalProfile = getActiveCalibrationProfile('ODDS_ANCHORED');
                }
                const cachedH2H =
                  baseFixture.prediction.measurements?.h2h ||
                  db.getPredictionMeasurement(baseFixture.id, baseFixture.homeTeam, baseFixture.awayTeam, {
                    div: baseFixture.league,
                    leagueName: baseFixture.leagueName,
                    stage: baseFixture.stage,
                  });
                const repredicted = ServerEngine.predictFixtureUnified(
                  { ...baseFixture, marketOdds: entry.mergedOdds },
                  cachedUniverse,
                  activeSettings,
                  cachedH2H,
                  {
                    information: baseFixture.information,
                    restDaysHome: baseFixture.restDaysHome,
                    restDaysAway: baseFixture.restDaysAway,
                    stage: baseFixture.stage,
                  },
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  {
                    effectiveMinDepth,
                    calibrationProfile: cachedOddsCalProfile ?? undefined,
                    beforeDate: baseFixture.matchDate,
                    excludeFixtureId: baseFixture.id,
                    leagueRule: baseFixture.prediction.leagueRuleContext ?? undefined,
                  }
                );
                if (repredicted?.prediction) {
                  syncedFixture = {
                    ...repredicted,
                    marketOdds: entry.mergedOdds,
                    prediction: {
                      ...repredicted.prediction,
                      marketOdds: entry.mergedOdds,
                    },
                  };
                }
              } catch {
                syncedFixture = null;
              }
            }

            if (!syncedFixture) {
              const updatedPred = {
                ...baseFixture.prediction,
                marketOdds: entry.mergedOdds,
              };
              const leagueRule =
                updatedPred.leagueRuleContext ||
                db.getLeagueRule(baseFixture.league, baseFixture.leagueName) ||
                resolveTierRuleFallback(baseFixture.league, baseFixture.leagueName, baseFixture.stage);
              const calc = ApexEngine.calculateMarkets(
                updatedPred,
                activeSettings,
                baseFixture.homeTeam,
                baseFixture.awayTeam,
                entry.mergedOdds,
                { effectiveMinDepth, leagueRule }
              );
              syncedFixture = {
                ...baseFixture,
                marketOdds: entry.mergedOdds,
                markets: calc.markets,
                mostLikelyOutcome: calc.mostLikelyOutcome,
                prediction: {
                  ...updatedPred,
                  mostLikelyOutcome: calc.mostLikelyOutcome,
                  bestValueBet: calc.bestValueBet,
                },
              };
            }

            if (target) {
              target.marketOdds = entry.mergedOdds;
              target.markets = syncedFixture.markets;
              target.mostLikelyOutcome = syncedFixture.mostLikelyOutcome;
              target.prediction = syncedFixture.prediction;
            }
            fixturesToResyncPredictions.push(syncedFixture);
            fixturesToSaveValueEdge.push(syncedFixture);
            continue;
          }
        }

        if (target) {
          target.marketOdds = entry.mergedOdds;
          if (target.prediction) {
            fixturesToSaveValueEdge.push(target);
          }
        } else if (predictedFixture?.prediction) {
          predictedFixture.marketOdds = entry.mergedOdds;
          fixturesToSaveValueEdge.push(predictedFixture);
        }
      }

      if (fixturesToResyncPredictions.length > 0) {
        db.saveUpcomingFixturesSync(fixturesToResyncPredictions);
        predictionsDb.savePredictionsSync(fixturesToResyncPredictions, { quiet: true });
      }
      if (fixturesToSaveValueEdge.length > 0) {
        valueEdgeDb.saveValueEdgeRecommendations(fixturesToSaveValueEdge);
      }
    } catch (err: any) {
      console.warn('[MelbetOddsService] Non-fatal odds-to-prediction sync notice:', err?.message);
    }
  }

/**
 * U1 — champs-scoped VZip harvest (2027-01-02, GO verdict in
 * FULL_SYNC_U1_PROBE.md; design B1 in MELBET_BULK_ENDPOINTS.md §5).
 *
 * One `Get1x2_VZip?sports=1&champs={LI}&count=500&lng=en&mode=4&getEmpty=true`
 * request per championship (~175 requests, ~2-3 min pacing) replaces
 * most of the ~3,000-request per-fixture odds lane: the response
 * carries E+AE odds for every real game in the champ, across several
 * days (probe: 194/194 real games vs ChampZip ground truth, E+AE on
 * 100% of them; the short horizons are Melbet's own listing horizon,
 * not VZip truncation — no method recovers those days yet).
 *
 * Shape: group the fixtures by championship (via
 * getActiveMelbetLeagues), then PER CHAMP — fetch, slim+filter,
 * match, parse E+AE, persist, drop. The raw payload never
 * accumulates: only the current champ's games are in memory, plus
 * the small pending batch (flushed at the same threshold the
 * prefetch uses). No new large in-memory structure; the Q3
 * 2000-entry game-match cache cap is untouched.
 *
 * Rules, all composed with the existing lane:
 * - TTL: a fixture with fresh cached Melbet odds (getOddsTtlMsForFixture
 *   tiers, same rule Q4 restores) is not a harvest candidate, and a
 *   champ with no candidates is never fetched — so a watchdog resume
 *   re-runs this step almost free, and harvested odds compose with
 *   the Q4 honorOddsTtl skip in the chunks that follow.
 * - Date guard: matching is pickBestMatch (12h/24h kickoff
 *   tolerance) for team matches, plus isFastIngestDateCompatible for
 *   direct-id matches — a fixture days away from the harvested game
 *   never inherits its odds.
 * - Filtering: TG prop subgames and Home/Away placeholders are
 *   dropped before matching (and before the counter row counts them).
 * - Truncation: GC > 50 && VZip items >= 50 flags the champ (same
 *   rule as the ChampZip fallback); flagged champs are logged and
 *   their unmatched fixtures fall through to the per-fixture path —
 *   nothing is silently dropped.
 * - GetGameZip stays the fallback/top-up: fixtures the harvest
 *   misses for any reason (champ fetch failed, game not listed,
 *   horizon tail) simply have no harvested odds, and the existing
 *   per-fixture search + GetGameZip path picks them up. Correct
 *   scores, combos, multigoals and win-to-nil are GE-only and stay
 *   on that path — except that previously cached GE-only markets
 *   for a harvested fixture are preserved across the save (see
 *   preserveGeOnlyMarkets), so the harvest never shrinks a
 *   fixture's stored market set.
 * - Pacing: every request goes through fetchMelbetJsonDetailed
 *   (1 req/s/host, origin failover) like every other Melbet call.
 *   A HostDeferredError (Retry-After > 600 s) stops the harvest and
 *   returns the partial result; the chunked lane's own deferral
 *   handling takes it from there.
 */
public async harvestVzipOddsForFixtures(
  upcoming: Fixture[],
  options?: {
    signal?: AbortSignal;
    shouldStop?: () => boolean;
    /** PHASE 1 COUNTERS: one per-champ VZip row per fetched champ. */
    counters?: SyncCounters;
  }
): Promise<VzipHarvestResult> {
  const zero: VzipHarvestResult = {
    champsFetched: 0,
    champsFailed: 0,
    champsTruncated: 0,
    fixturesMatched: 0,
    fixturesMissed: 0,
    requests: 0,
  };
  if (!isScrapingEnabled() || !isSqliteEnabled() || !upcoming || upcoming.length === 0) return zero;
  const isStopped = () =>
    Boolean(
      options?.signal?.aborted ||
        options?.shouldStop?.() ||
        !isScrapingEnabled() ||
        !isSqliteEnabled() ||
        this.areAllOriginsHardBlocked()
    );
  if (isStopped()) return zero;

  const leagues = await this.getActiveMelbetLeagues({ signal: options?.signal });
  if (leagues.length === 0 || isStopped()) return zero;

  // code / alias / raw-title -> champ, for fixture -> champ grouping.
  const champByKey = new Map<string, { champId: number; expectedGames?: number }>();
  for (const league of leagues) {
    const entry = { champId: league.champId, expectedGames: league.expectedGames };
    const addKey = (val?: string) => {
      const k = cleanStr(val || '');
      if (k && !champByKey.has(k)) champByKey.set(k, entry);
    };
    addKey(league.code);
    for (const a of league.aliases || []) addKey(a);
    addKey(league.rawTitle);
    addKey(`${league.country}_${league.name}`);
  }
  const resolveChampForFixture = (f: Fixture): { champId: number; expectedGames?: number } | undefined => {
    const direct = champByKey.get(cleanStr(f.league || ''));
    if (direct) return direct;
    for (const alias of getLeagueAliases(f.league || '')) {
      const hit = champByKey.get(cleanStr(alias));
      if (hit) return hit;
    }
    return (
      champByKey.get(cleanStr(f.leagueName || '')) || champByKey.get(cleanStr((f as any).stage || ''))
    );
  };

  const nowMs = Date.now();
  const existingOddsMap = db.getBatchMatchOddsCache(upcoming.map((f) => f.id));
  // Group only harvest candidates: fixtures that are playable and
  // lack fresh cached Melbet odds (same TTL rule as the Q4 skip).
  const byChamp = new Map<number, { expectedGames?: number; name: string; fixtures: Fixture[] }>();
  for (const f of upcoming) {
    if (f.status === 'FINISHED' || f.status === 'CANCELLED' || f.status === 'POSTPONED') continue;
    const cleanId = cleanFixtureId(f.id);
    if (!cleanId) continue;
    if (f.status !== 'LIVE') {
      let koMs: number | null = null;
      if (f.timestamp && Number.isFinite(f.timestamp) && f.timestamp > 0) {
        koMs = f.timestamp > 1e11 ? f.timestamp : f.timestamp * 1000;
      } else if (f.matchDate && /^\d{4}-\d{2}-\d{2}$/.test(f.matchDate) && f.kickOffTime && /^\d{2}:\d{2}/.test(f.kickOffTime)) {
        const parsed = Date.parse(`${f.matchDate}T${f.kickOffTime.slice(0, 5)}:00.000Z`);
        if (Number.isFinite(parsed)) koMs = parsed;
      }
      if (koMs !== null && nowMs - koMs > 15 * 60_000) continue;
    }
    const existing = existingOddsMap.get(cleanId) || existingOddsMap.get(f.id);
    const isMissing = !existing || existing.provider !== 'MELBET';
    if (
      !isMissing &&
      !this.isCachedOddsExpired(existing, {
        matchDate: f.matchDate,
        kickOffTime: f.kickOffTime,
        timestamp: f.timestamp,
        status: f.status,
      })
    ) {
      continue;
    }
    const champ = resolveChampForFixture(f);
    if (!champ) continue;
    let group = byChamp.get(champ.champId);
    if (!group) {
      const league = leagues.find((l) => l.champId === champ.champId);
      group = { expectedGames: champ.expectedGames, name: league?.name || league?.rawTitle || String(champ.champId), fixtures: [] };
      byChamp.set(champ.champId, group);
    }
    group.fixtures.push(f);
  }
  if (byChamp.size === 0 || isStopped()) return zero;

  // Most fixtures first, so an early stop still covers the most.
  const orderedChamps = Array.from(byChamp.entries()).sort(
    ([, a], [, b]) =>
      b.fixtures.length - a.fixtures.length || (b.expectedGames || 0) - (a.expectedGames || 0)
  );

  const result: VzipHarvestResult = { ...zero };
  const batchThreshold = runtimeConstraints.isLowMemoryMode ? 32 : 24;
  const pendingBatch: Array<{ fixtureId: string; odds: ScrapedMarketOdds }> = [];
  const targetByCleanId = new Map<string, Fixture>();
  const flushHarvestBatch = () => {
    if (pendingBatch.length === 0 || !isSqliteEnabled()) return;
    const batch = pendingBatch.splice(0, pendingBatch.length);
    try {
      const mergedMap = db.saveMatchOddsBatch(batch);
      for (const [cleanId, mergedOdds] of mergedMap.entries()) {
        const target = targetByCleanId.get(cleanId);
        targetByCleanId.delete(cleanId);
        if (target) target.marketOdds = mergedOdds;
      }
    } catch (err: any) {
      loggerService.addLog({
        level: 'WARN',
        category: 'DATABASE',
        source: 'MelbetOdds',
        message: `Melbet VZip harvest batch save warning: ${err?.message || err}`,
        details: formatErrorDetails(err, { batchSize: batch.length }),
      });
    } finally {
      for (const item of batch) targetByCleanId.delete(item.fixtureId);
    }
  };

  for (const [champId, group] of orderedChamps) {
    if (isStopped()) break;
    const champIdEncoded = encodeURIComponent(String(champId));
    let vzipRes: {
      data: { Value?: MelbetGameSummary[] } | null;
      ok: boolean;
      status: number;
      rateLimited: boolean;
      transient: boolean;
    };
    try {
      vzipRes = await this.fetchMelbetJsonDetailed<{ Value?: MelbetGameSummary[] }>(
        `/service-api/LineFeed/Get1x2_VZip?sports=1&champs=${champIdEncoded}&count=500&lng=en&mode=4&getEmpty=true`,
        options?.signal
      );
    } catch (err: any) {
      if (err instanceof HostDeferredError) {
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'MelbetOdds',
          message: `Melbet VZip harvest deferred: ${err.host} demanded Retry-After ${Math.round(err.retryAfterMs / 1000)}s (> 600s) — stopping the harvest with ${result.fixturesMatched} fixtures covered`,
          details: { fixturesMatched: result.fixturesMatched, champsFetched: result.champsFetched },
        });
        break;
      }
      throw err;
    }
    result.requests++;

    const rawItems = Array.isArray(vzipRes.data?.Value) ? vzipRes.data.Value : [];
    if (!vzipRes.ok || rawItems.length === 0) {
      // No data for this champ: record the failed row and let the
      // per-fixture path cover its fixtures (they count as missed).
      result.champsFailed++;
      result.fixturesMissed += group.fixtures.length;
      this.recordHarvestCounterRow(options?.counters, champId, group.name, group.expectedGames, [], false, true);
      continue;
    }

    // Filter BEFORE matching and counting: TG prop subgames (E: [])
    // and Home/Away placeholders are not real games (probe §"Results").
    const games = rawItems
      .filter((g) => {
        if (!g || typeof g.I !== 'number') return false;
        if (g.TG && String(g.TG).trim().length > 0) return false;
        const home = String(g.O1E || g.O1 || '').trim();
        const away = String(g.O2E || g.O2 || '').trim();
        if (!home || !away) return false;
        if (isSpecialOrFakeMatch(home, away)) return false;
        return true;
      })
      .map((g) => slimGameSummary(g, false));
    const truncated =
      typeof group.expectedGames === 'number' && group.expectedGames > 50 && rawItems.length >= 50;
    result.champsFetched++;
    if (truncated) {
      result.champsTruncated++;
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'MelbetOdds',
        message: `Melbet VZip harvest truncated: champ ${champId} (${group.name}) returned ${rawItems.length} items against GC ${group.expectedGames} — its unmatched fixtures fall back to the per-fixture path`,
        details: { champId, expectedGames: group.expectedGames, vzipItems: rawItems.length },
      });
    }
    this.recordHarvestCounterRow(options?.counters, champId, group.name, group.expectedGames, games, truncated, false);

    // Match this champ's fixtures against its own games only.
    const gameById = new Map<number, MelbetGameSummary>();
    for (const g of games) {
      if (typeof g.I === 'number' && g.I > 0 && !gameById.has(g.I)) gameById.set(g.I, g);
    }
    for (const f of group.fixtures) {
      if (isStopped()) break;
      const cleanId = cleanFixtureId(f.id);
      if (!cleanId) {
        result.fixturesMissed++;
        continue;
      }
      const lookup: MelbetFixtureLookup = {
        matchId: f.id,
        homeTeam: f.homeTeam,
        awayTeam: f.awayTeam,
        matchDate: f.matchDate,
        kickOffTime: f.kickOffTime,
        timestamp: f.timestamp,
        leagueName: f.leagueName || f.league,
        status: f.status,
      };
      const targetTsSec = parseTargetTimestampSec(lookup);
      let matched: MelbetGameSummary | null = null;
      const directId = this.extractDirectMelbetGameId(f.id);
      if (directId !== null) {
        const byId = gameById.get(directId);
        if (byId && this.isFastIngestDateCompatible(f, byId)) matched = byId;
      }
      if (!matched) {
        matched = this.pickBestMatch(lookup, games, targetTsSec);
      }
      if (!matched || typeof matched.I !== 'number') {
        result.fixturesMissed++;
        continue;
      }
      let parsed: ScrapedMarketOdds | null = null;
      try {
        parsed =
          Array.isArray(matched.E) && matched.E.length > 0
            ? this.parseGameZipToOdds({ E: matched.E, AE: matched.AE }, matched.I)
            : null;
      } catch {
        parsed = null;
      }
      if (!parsed || !parsed.marketOddsByKey || Object.keys(parsed.marketOddsByKey).length === 0) {
        result.fixturesMissed++;
        continue;
      }
      const merged = this.preserveGeOnlyMarkets(parsed, existingOddsMap.get(cleanId) || existingOddsMap.get(f.id));
      f.marketOdds = merged;
      targetByCleanId.set(cleanId, f);
      pendingBatch.push({ fixtureId: cleanId, odds: merged });
      result.fixturesMatched++;
      if (pendingBatch.length >= batchThreshold) flushHarvestBatch();
    }
    // Per-champ parse/persist/drop: `games` (and the raw payload
    // above it) go out of scope here; nothing is retained across champs.
    if (isStopped()) break;
  }

  flushHarvestBatch();
  targetByCleanId.clear();
  loggerService.addLog({
    level: 'SUCCESS',
    category: 'SCRAPER',
    source: 'MelbetOdds',
    message: `Melbet VZip harvest: ${result.fixturesMatched} fixtures covered from ${result.champsFetched} champs (${result.requests} requests, ${result.champsTruncated} truncated, ${result.champsFailed} failed, ${result.fixturesMissed} missed -> per-fixture path)`,
    details: { ...result },
  });
  return result;
}

private recordHarvestCounterRow(
  counters: SyncCounters | undefined,
  champId: number,
  champName: string,
  expectedGames: number | undefined,
  games: Array<{ O1?: string; O2?: string; S?: number }>,
  truncated: boolean,
  failed: boolean
): void {
  if (!counters) return;
  // Discovery (Stage 2) already recorded a ChampZip row for this
  // champ; keep its champZipGames — the harvest row replaces only
  // the VZip side (recordVzipChampRow upserts by champId).
  const prev = counters.vzip.champs.find((r) => r.champId === champId);
  const prevChampZipGames = prev?.champZipGames ?? 0;
  recordVzipChampRow(
    counters,
    { LI: champId, LE: champName, GC: expectedGames },
    games,
    false,
    truncated,
    failed
  );
  if (prevChampZipGames > 0) {
    const row = counters.vzip.champs.find((r) => r.champId === champId);
    if (row) row.champZipGames = Math.max(row.champZipGames, prevChampZipGames);
  }
}

/**
 * U1 (2027-01-02): a harvest save must never shrink a fixture's
 * stored market set. The E+AE parse cannot carry GE-only markets
 * (correct scores, combos, multigoals, win-to-nil), and
 * saveMatchOddsBatch replaces the stored row — so without this,
 * a fixture with stale cached GE odds would lose those markets
 * when its fresh E+AE odds land (the pre-existing top-listing
 * fast-ingest has the same shape, but the harvest must not make
 * coverage worse). Previously cached GE-only keys are carried into
 * the harvested odds; every shared key keeps the fresh harvested
 * value, which is identical to the GetGameZip value for that
 * fixture+market.
 */
private preserveGeOnlyMarkets(
  harvested: ScrapedMarketOdds,
  cached: ScrapedMarketOdds | undefined
): ScrapedMarketOdds {
  if (!cached || cached.provider !== 'MELBET') return harvested;
  const harvestedKeys = harvested.marketOddsByKey || {};
  const kept: Partial<Record<MarketKey, number>> = {};
  let keptAny = false;
  for (const [key, val] of Object.entries(cached.marketOddsByKey || {})) {
    if ((harvestedKeys as Record<string, number | undefined>)[key] !== undefined) continue;
    if (/^(COMBO_|MULTIGOALS_)/.test(key) || /_TO_NIL$/.test(key)) {
      (kept as Record<string, number>)[key] = val as number;
      keptAny = true;
    }
  }
  const keepScores =
    !harvested.correctScores && cached.correctScores && Object.keys(cached.correctScores).length > 0;
  if (!keptAny && !keepScores) return harvested;
  return {
    ...harvested,
    marketOddsByKey: { ...kept, ...harvestedKeys },
    ...(keepScores
      ? { correctScores: cached.correctScores, topCorrectScores: cached.topCorrectScores }
      : {}),
  };
}

  /**
   * Prefetches and persists Melbet pre-match market odds across all market types into SQLite
   * (match_odds_cache & upcoming_fixtures) with tiered kickoff-proximity TTL refreshes so
   * closing/opening line steam deltas populate accurately prior to kickoff.
   */
  /**
   * Prefetches Melbet odds for upcoming fixtures.
   *
   * `ungated` (Full Sync only, since the 2026-12-31 sync-gate removal):
   * fetch every candidate fresh — ignore the match-odds cache (a fixture
   * with fresh cached odds is re-fetched), run at the caller-provided
   * concurrency instead of the internal 2/4 JSON cap, and never trip the
   * consecutive-failure breaker or stop merely because origins are
   * cooling. The run still stops on job termination, scraping disabled,
   * or ALL Melbet origins hard-blocked (isStopped), and per-request
   * timeouts still apply. Fetched odds are still WRITTEN to
   * match_odds_cache (display / prediction read it).
   *
   * Q4 (2027-01-02): `honorOddsTtl` restores ONLY the TTL cache skip
   * inside an ungated run — a fixture with cached Melbet odds inside
   * its kickoff-proximity TTL (30 min / 2 h / 6 h, see
   * getOddsTtlMsForFixture) is skipped because its odds are already
   * present and current; stale fixtures are still fetched, and the
   * ungated concurrency / breaker / cooling behaviour is untouched.
   */
  async prefetchOddsForUpcomingFixtures(
    upcoming: Fixture[],
    limit = 200,
    concurrency = 6,
    onProgress?: (processed: number, total: number, fetchedCount: number) => void,
    options?: {
      forceRefreshAll?: boolean;
      skipPredictionSync?: boolean;
      shouldStop?: () => boolean;
      signal?: AbortSignal;
      /** Full Sync: fetch every candidate fresh, no cache skip, no breaker, no cooling stop. */
      ungated?: boolean;
      /** Q4: in an ungated (Full Sync) run, still skip fixtures whose
       * cached Melbet odds are within their kickoff-proximity TTL.
       * The ungated concurrency / breaker / cooling behaviour stays. */
      honorOddsTtl?: boolean;
      /** Job-scoped negative game-match horizon (epoch ms): fixtures
       * lane 1 proved absent from Melbet after this time fail fast
       * with zero requests in this prefetch run. Only the second odds
       * pass sets it. */
      honorNegativeGameCacheSinceMs?: number;
      /** PHASE 1 COUNTERS (2027-01-02): when provided, the Q4 TTL
       * skip/would-skip counts are recorded on this object.
       * `counterLane` says which odds lane this call is (lane 1 or
       * the second pass). Omitted by non-Full-Sync callers. */
      counters?: SyncCounters;
      counterLane?: 'lane1' | 'pass2';
    }
  ): Promise<number> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || !upcoming || upcoming.length === 0) return 0;

    const existingOddsMap = db.getBatchMatchOddsCache(upcoming.map((f) => f.id));
    const nowMs = Date.now();
    const ungated = options?.ungated ?? false;
    // Q4: honorOddsTtl restores the TTL cache skip inside an ungated
    // run — only cached odds that are fresh (within the
    // kickoff-proximity TTL) skip the re-fetch. Everything else about
    // ungated (concurrency, no breaker, no cooling stop) is untouched.
    const forceRefreshAll = (options?.forceRefreshAll || ungated) && !options?.honorOddsTtl;
    const isStopped = () =>
      Boolean(
        options?.signal?.aborted ||
          options?.shouldStop?.() ||
          !isScrapingEnabled() ||
          !isSqliteEnabled() ||
          this.areAllOriginsHardBlocked()
      );

    // Hydrate any already-cached Melbet odds onto incoming fixtures first
    for (const f of upcoming) {
      const cleanId = cleanFixtureId(f.id);
      const cached = existingOddsMap.get(cleanId) || existingOddsMap.get(f.id);
      if (cached && cached.provider === 'MELBET') {
        f.marketOdds = cached;
      } else if (f.marketOdds && f.marketOdds.provider !== 'MELBET') {
        f.marketOdds = undefined;
      }
    }

    const candidateEntries = upcoming
      .map((f) => {
        if (f.status === 'FINISHED' || f.status === 'CANCELLED' || f.status === 'POSTPONED') return null;
        const cleanId = cleanFixtureId(f.id);
        if (!cleanId) return null;

        // Skip past-kickoff non-LIVE matches (>15m after scheduled kickoff)
        if (f.status !== 'LIVE') {
          let koMs: number | null = null;
          if (f.timestamp && Number.isFinite(f.timestamp) && f.timestamp > 0) {
            koMs = f.timestamp > 1e11 ? f.timestamp : f.timestamp * 1000;
          } else if (f.matchDate && /^\d{4}-\d{2}-\d{2}$/.test(f.matchDate) && f.kickOffTime && /^\d{2}:\d{2}/.test(f.kickOffTime)) {
            const parsed = Date.parse(`${f.matchDate}T${f.kickOffTime.slice(0, 5)}:00.000Z`);
            if (Number.isFinite(parsed)) koMs = parsed;
          }
          if (koMs !== null && nowMs - koMs > 15 * 60_000) {
            return null;
          }
        }

        const existing = existingOddsMap.get(cleanId) || existingOddsMap.get(f.id);
        const isMissing = !existing || existing.provider !== 'MELBET';
        const isExpired = !isMissing && this.isCachedOddsExpired(existing, {
          matchDate: f.matchDate,
          kickOffTime: f.kickOffTime,
          timestamp: f.timestamp,
          status: f.status,
        });
        // PHASE 1 COUNTERS (item 5): a fixture with fresh cached odds
        // in an ungated run is either skipped by the Q4 honorOddsTtl
        // rule (ttlFreshSkipped) or re-fetched despite it (the rule
        // would have skipped it — ttlFreshWouldSkip). Gated runs do
        // not count: their TTL skip is the normal cache behaviour,
        // not the restored Q4 rule. Behaviour is unchanged: the
        // return-null / fall-through decisions are exactly the old
        // `!isMissing && !isExpired && !forceRefreshAll` test.
        if (!isMissing && !isExpired) {
          if (ungated && options?.counters) {
            const bucket = options.counters.odds[options.counterLane ?? 'lane1'];
            if (options.honorOddsTtl) bucket.ttlFreshSkipped++;
            else bucket.ttlFreshWouldSkip++;
          }
          if (!forceRefreshAll) return null;
        }
        return { fixture: f, isMissing };
      })
      .filter((x): x is { fixture: Fixture; isMissing: boolean } => Boolean(x))
      .sort((a, b) => {
        // Prioritize missing odds before TTL refreshes, then popularity, then kickoff imminence
        if (a.isMissing !== b.isMissing) return a.isMissing ? -1 : 1;
        const pa = getLeaguePriority(a.fixture.league, a.fixture.leagueName);
        const pb = getLeaguePriority(b.fixture.league, b.fixture.leagueName);
        if (pa !== pb) return pb - pa;
        const da = `${a.fixture.matchDate} ${a.fixture.kickOffTime}`;
        const dbDate = `${b.fixture.matchDate} ${b.fixture.kickOffTime}`;
        return da.localeCompare(dbDate);
      });

    // If limit > 0, cap the candidates; if limit === 0, process all candidates without limit!
    const candidates = limit > 0 ? candidateEntries.slice(0, limit).map((x) => x.fixture) : candidateEntries.map((x) => x.fixture);

    if (candidates.length === 0 || isStopped()) return 0;

    // 1. Preload top listing games summary (contains top 1000 games and base 1X2, Totals, DC odds in .E)
    const topGames = await this.getTopListingGames(options?.signal).catch((topErr: any) => {
      if (loggerService.isSyncVerboseMode()) {
        loggerService.addLog({
          level: 'WARN',
          category: 'SCRAPER',
          source: 'MelbetOdds',
          message: `Melbet top-listing games preload failed: ${topErr?.message || topErr}`,
          details: formatErrorDetails(topErr),
        });
      }
      return [];
    });
    if (isStopped()) return 0;

    let fetchedCount = 0;
    let processedCount = 0;
    const pendingBatch: Array<{ fixtureId: string; odds: ScrapedMarketOdds }> = [];
    const candidateByCleanId = new Map<string, Fixture>();
    const batchThreshold = runtimeConstraints.isLowMemoryMode ? 32 : 24;

    const flushPendingBatch = () => {
      if (pendingBatch.length === 0 || !isSqliteEnabled()) return;
      const batchToSave = pendingBatch.splice(0, pendingBatch.length);
      try {
        const mergedMap = db.saveMatchOddsBatch(batchToSave);
        if (options?.skipPredictionSync) {
          for (const [cleanId, mergedOdds] of mergedMap.entries()) {
            const target = candidateByCleanId.get(cleanId);
            candidateByCleanId.delete(cleanId);
            if (target) {
              target.marketOdds = mergedOdds;
            }
          }
          return;
        }
        const entries: Array<{ cleanId: string; mergedOdds: ScrapedMarketOdds; candidateFixture?: Fixture }> = [];
        for (const [cleanId, mergedOdds] of mergedMap.entries()) {
          const target = candidateByCleanId.get(cleanId);
          candidateByCleanId.delete(cleanId);
          entries.push({ cleanId, mergedOdds, candidateFixture: target });
        }
        this.syncUpdatedOddsToPredictions(entries);
      } catch (err: any) {
        loggerService.addLog({
          level: 'WARN',
          category: 'DATABASE',
          source: 'MelbetOdds',
          message: `Melbet odds batch save warning: ${err?.message || err}`,
          details: formatErrorDetails(err, { batchSize: batchToSave.length }),
        });
      } finally {
        for (const item of batchToSave) {
          candidateByCleanId.delete(item.fixtureId);
        }
      }
    };

    // 2. Fast-ingest base odds from top listing games for matching candidates (avoids 100s of HTTP GetGameZip calls!)
    const remainingCandidates: Fixture[] = [];
    const topGameById = new Map<number, MelbetGameSummary>();
    const topGameByTeams = new Map<string, MelbetGameSummary>();

    for (const g of topGames) {
      if (typeof g.I === 'number' && g.I > 0) {
        topGameById.set(g.I, g);
      }
      const c1 = cleanStr(g.O1 || '');
      const c2 = cleanStr(g.O2 || '');
      if (c1 && c2) {
        topGameByTeams.set(`${c1}:::${c2}`, g);
      }
    }

    for (const f of candidates) {
      const cleanId = cleanFixtureId(f.id);
      const directId = this.extractDirectMelbetGameId(f.id);
      let matchedGame = directId ? topGameById.get(directId) : undefined;
      if (!matchedGame) {
        const key = `${cleanStr(f.homeTeam)}:::${cleanStr(f.awayTeam)}`;
        matchedGame = topGameByTeams.get(key);
      }
      // U1 date guard: a same-pair fixture days away from the listed
      // game must not inherit its odds (see isFastIngestDateCompatible).
      if (matchedGame && !this.isFastIngestDateCompatible(f, matchedGame)) {
        matchedGame = undefined;
      }

      let fastIngested = false;
      if (matchedGame && matchedGame.I && Array.isArray(matchedGame.E) && matchedGame.E.length > 0) {
        try {
          const baseOdds = this.parseGameZipToOdds(
            // U1: feed AE through the same fast-ingest path — the
            // listing game already carries it, and parseGameZipToOdds
            // merges it (DNB at 0, OVER/UNDER 4.5).
            { E: matchedGame.E, AE: matchedGame.AE },
            matchedGame.I
          );
          if (baseOdds && baseOdds.marketOddsByKey && Object.keys(baseOdds.marketOddsByKey).length > 0) {
            f.marketOdds = baseOdds;
            candidateByCleanId.set(cleanId, f);
            pendingBatch.push({ fixtureId: cleanId, odds: baseOdds });
            fetchedCount++;
            processedCount++;
            fastIngested = true;
          }
        } catch {}
      }

      if (!fastIngested) {
        remainingCandidates.push(f);
      }
    }

    if (pendingBatch.length > 0) {
      flushPendingBatch();
      if (onProgress) {
        try {
          onProgress(processedCount, candidates.length, fetchedCount);
        } catch {}
      }
    }

    if (remainingCandidates.length === 0 || isStopped()) {
      candidateByCleanId.clear();
      return fetchedCount;
    }

    // 3. For remaining candidates without fast-ingested odds, fetch individual GetGameZip
    let nextIndex = 0;
    let consecutiveFailures = 0;
    let totalFailures = 0;
    let breakerTripped = false;
    // Per-host pacing deferral: a HostDeferredError (Melbet Retry-After >
    // 600 s) stops the whole lane — remaining fixtures are retried on the
    // next sync, not churned through while the host is paused.
    let hostDeferred: HostDeferredError | null = null;
    // Ungated (Full Sync): no consecutive-failure breaker — every
    // candidate is attempted. (The hard-block stop in isStopped stays.)
    const maxConsecutiveFailures = ungated
      ? Number.POSITIVE_INFINITY
      : runtimeConstraints.isLowMemoryMode
        ? 8
        : 12;
    const jsonConcurrencyCap = runtimeConstraints.isLowMemoryMode ? 2 : 4;
    // Ungated (Full Sync): run at the caller-provided concurrency
    // instead of the internal 2/4 JSON cap.
    const safeConcurrency = ungated
      ? Math.max(1, concurrency || 6)
      : Math.max(1, Math.min(jsonConcurrencyCap, concurrency || jsonConcurrencyCap));
    let lastProgressReportAt = Date.now();

    // Ungated (Full Sync): do not stop merely because origins are
    // cooling — keep attempting until the job itself terminates.
    const shouldAbortWorkers = () =>
      isStopped() || breakerTripped || hostDeferred !== null || (!ungated && this.areAllOriginsCooling(3_000));

    const worker = async () => {
      while (!shouldAbortWorkers()) {
        const idx = nextIndex++;
        if (idx >= remainingCandidates.length) break;
        const f = remainingCandidates[idx];
        const cleanId = cleanFixtureId(f.id);
        const odds = await this.fetchMatchOdds(f.id, {
          homeTeam: f.homeTeam,
          awayTeam: f.awayTeam,
          matchDate: f.matchDate,
          kickOffTime: f.kickOffTime,
          timestamp: f.timestamp,
          leagueName: f.leagueName || f.league,
          status: f.status,
          forceRefresh: true,
          skipDbSave: true,
          signal: options?.signal,
          honorNegativeGameCacheSinceMs: options?.honorNegativeGameCacheSinceMs,
        }).catch((oddsFetchErr: any) => {
          if (oddsFetchErr instanceof HostDeferredError) {
            // Record once and stop the lane; do not log per fixture.
            if (!hostDeferred) hostDeferred = oddsFetchErr;
            return null;
          }
          if (loggerService.isSyncVerboseMode() && (totalFailures < 12 || totalFailures % 15 === 0)) {
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'MelbetOdds',
              message: `Melbet GetGameZip exception for ${f.homeTeam} vs ${f.awayTeam} (${cleanId}): ${oddsFetchErr?.message || oddsFetchErr}`,
              details: formatErrorDetails(oddsFetchErr, { fixtureId: f.id, league: f.league }),
            });
          }
          return null;
        });

        processedCount++;
        if (odds) {
          consecutiveFailures = 0;
          f.marketOdds = odds;
          candidateByCleanId.set(cleanId, f);
          pendingBatch.push({ fixtureId: cleanId, odds });
          fetchedCount++;
        } else if (!options?.signal?.aborted) {
          consecutiveFailures++;
          totalFailures++;
          if (consecutiveFailures >= maxConsecutiveFailures || (!ungated && this.areAllOriginsCooling(3_000))) {
            breakerTripped = true;
          }
        }

        if (pendingBatch.length >= batchThreshold) {
          flushPendingBatch();
        }

        const nowMs = Date.now();
        if (onProgress && (processedCount % 2 === 0 || nowMs - lastProgressReportAt >= 1500 || processedCount === candidates.length)) {
          lastProgressReportAt = nowMs;
          try {
            onProgress(processedCount, candidates.length, fetchedCount);
          } catch {}
        }

        if (processedCount % 10 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    };

    const workerCount = Math.min(safeConcurrency, remainingCandidates.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // Flush any remaining matches even if stopped early by step budget or breaker
    flushPendingBatch();
    candidateByCleanId.clear();
    if (onProgress) {
      try {
        onProgress(processedCount, candidates.length, fetchedCount);
      } catch {}
    }

    if (hostDeferred) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'MelbetOdds',
        message: `Melbet odds prefetch deferred: ${hostDeferred.host} demanded Retry-After ${Math.round(hostDeferred.retryAfterMs / 1000)}s (> 600s) — ${fetchedCount} captured, ${candidates.length - processedCount} deferred to the next sync`,
        details: { fetchedCount, processedCount, totalFailures, totalCandidates: candidates.length },
      });
    } else if (!ungated && (breakerTripped || this.areAllOriginsCooling(3_000))) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'MelbetOdds',
        message: `Stopped Melbet odds prefetch early to prevent rate-limit stall (${fetchedCount} captured, ${totalFailures} failed attempts, ${candidates.length - processedCount} deferred)`,
        details: { fetchedCount, processedCount, totalFailures, consecutiveFailures, totalCandidates: candidates.length },
      });
    } else {
      loggerService.addLog({
        level: 'SUCCESS',
        category: 'SCRAPER',
        source: 'MelbetOdds',
        message: `Scraped & persisted Melbet all-markets odds for ${fetchedCount}/${processedCount} upcoming fixtures (${candidates.length} total candidates) into SQLite`,
        details: { fetchedCount, processedCount, totalFailures, totalCandidates: candidates.length, totalCached: existingOddsMap.size + fetchedCount },
      });
    }

    return fetchedCount;
  }
}

export const melbetOddsService = new MelbetOddsService();
