import { Fixture, MarketKey, ScrapedMarketOdds } from '../core/types.js';
import { foldLatinAccents, teamMatchScore } from '../core/feedParser.js';
import { isSimulationLeague } from '../core/leagueMapper.js';
import { isDisallowedMarketKey } from '../core/marketEvaluator.js';
import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { valueEdgeDb } from '../core/valueEdgeDb.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import { getLeaguePriority } from '../core/leaguePriority.js';
import { powerDevig2Way, powerDevig3Way, powerDevigOdds } from '../core/oddsMath.js';
import { loggerService } from './loggerService.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';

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

const LISTING_CACHE_TTL_MS = 3 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const GAME_ID_CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 7000;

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

interface MelbetGameSummary {
  I?: number;
  CI?: number;
  O1?: string;
  O1E?: string;
  O2?: string;
  O2E?: string;
  L?: string;
  LE?: string;
  CN?: string;
  S?: number;
  SI?: number;
  TG?: string;
  EC?: number;
  isLive?: boolean;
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

export class MelbetOddsService {
  private listingCache: { fetchedAt: number; games: MelbetGameSummary[] } | null = null;
  private listingPromise: Promise<MelbetGameSummary[]> | null = null;
  private searchCache = new Map<string, { fetchedAt: number; games: MelbetGameSummary[] }>();
  private inFlightSearches = new Map<string, Promise<MelbetGameSummary[]>>();
  private gameMatchCache = new Map<string, { resolvedAt: number; gameId: number | null; isLive: boolean }>();

  public trimIdleCaches(): void {
    this.listingCache = null;
    this.searchCache.clear();
    this.gameMatchCache.clear();
  }

  private async fetchMelbetJson<T = any>(pathAndQuery: string): Promise<T | null> {
    if (!isScrapingEnabled()) return null;
    if (!pathAndQuery.startsWith('/service-api/')) {
      throw new Error(`Invalid Melbet API path: ${pathAndQuery}`);
    }

    for (const origin of ALLOWLISTED_MELBET_ORIGINS) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        const url = `${origin}${pathAndQuery}`;
        const res = await fetch(url, {
          method: 'GET',
          headers: MELBET_HEADERS,
          signal: controller.signal,
        });
        if (!res.ok) continue;
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('json')) continue;
        const json = (await res.json()) as T;
        if (json && typeof json === 'object') {
          return json;
        }
      } catch {
        // Try next mirror or return null cleanly
      } finally {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      }
    }
    return null;
  }

  private async getTopListingGames(): Promise<MelbetGameSummary[]> {
    if (!isScrapingEnabled()) return [];
    const now = Date.now();
    if (this.listingCache && now - this.listingCache.fetchedAt < LISTING_CACHE_TTL_MS) {
      return this.listingCache.games;
    }
    if (this.listingPromise) {
      return this.listingPromise;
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
            games.push({ ...item, isLive: true });
          }
        }
        for (const item of lineRes?.Value || []) {
          if (item && typeof item.I === 'number' && !seen.has(item.I)) {
            seen.add(item.I);
            games.push({ ...item, isLive: false });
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

    return this.listingPromise;
  }

  private async searchMelbetGames(query: string, includeLive: boolean): Promise<MelbetGameSummary[]> {
    if (!isScrapingEnabled()) return [];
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
            `/service-api/LineFeed/Web_SearchZip?text=${encoded}&lng=en&sport=1`
          ),
        ];
        if (includeLive) {
          requests.push(
            this.fetchMelbetJson<{ Value?: MelbetGameSummary[] }>(
              `/service-api/LiveFeed/Web_SearchZip?text=${encoded}&lng=en&sport=1`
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
              merged.push({ ...g, isLive: true });
            }
          }
        }
        if (responses[0]?.Value) {
          for (const g of responses[0].Value) {
            if (g && typeof g.I === 'number' && (g.SI === undefined || g.SI === 1) && !seen.has(g.I)) {
              seen.add(g.I);
              merged.push({ ...g, isLive: false });
            }
          }
        }

        const maxSearchEntries = runtimeConstraints.isLowMemoryMode ? 120 : 300;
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
      CYBER_OR_VIRTUAL_PATTERN.test(candLeague) ||
      CYBER_OR_VIRTUAL_PATTERN.test(candHome) ||
      CYBER_OR_VIRTUAL_PATTERN.test(candAway) ||
      isSimulationLeague(candLeague, candLeague, cand.CN, undefined, undefined, candHome, candAway)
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

  private async resolveMelbetGame(
    lookup: MelbetFixtureLookup,
    forceRefresh = false
  ): Promise<{ gameId: number; isLive: boolean } | null> {
    if (!isScrapingEnabled() || !lookup.homeTeam || !lookup.awayTeam) return null;

    const matchCacheKey = `${lookup.matchId || ''}|${lookup.homeTeam.toLowerCase()}|${lookup.awayTeam.toLowerCase()}|${lookup.matchDate || ''}`;
    if (!forceRefresh) {
      const cached = this.gameMatchCache.get(matchCacheKey);
      if (cached && Date.now() - cached.resolvedAt < GAME_ID_CACHE_TTL_MS) {
        return cached.gameId ? { gameId: cached.gameId, isLive: cached.isLive } : null;
      }
    }

    const targetTsSec = parseTargetTimestampSec(lookup);
    const includeLive =
      lookup.status === 'LIVE' ||
      Boolean(targetTsSec && Math.abs(Math.floor(Date.now() / 1000) - targetTsSec) <= 3 * 3600);

    // Step 1: Fast path against cached Get1x2_VZip top games
    const topGames = await this.getTopListingGames();
    let matched = this.pickBestMatch(lookup, topGames, targetTsSec);

    // Step 2: Query Web_SearchZip by Home team, then cleaned Home / Away token if needed
    if (!matched) {
      const cleanHome = cleanSearchQuery(lookup.homeTeam);
      const cleanAway = cleanSearchQuery(lookup.awayTeam);
      const foldedHome = foldLatinAccents(cleanHome);
      const foldedAway = foldLatinAccents(cleanAway);
      const queries = Array.from(
        new Set(
          [
            cleanHome,
            foldedHome,
            lookup.homeTeam.trim(),
            pickLongestToken(lookup.homeTeam),
            foldLatinAccents(pickLongestToken(lookup.homeTeam)),
            cleanAway,
            foldedAway,
          ].filter((q) => q.length >= 3)
        )
      );

      for (const q of queries) {
        const searchResults = await this.searchMelbetGames(q, includeLive);
        matched = this.pickBestMatch(lookup, searchResults, targetTsSec);
        if (matched) break;
      }
    }

    const maxMatchEntries = runtimeConstraints.isLowMemoryMode ? 300 : 1200;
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
    melbetGameId: number,
    lookup: MelbetFixtureLookup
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
    forceRefresh = false
  ): Promise<ScrapedMarketOdds | null> {
    if (!isScrapingEnabled()) return null;
    const resolved = await this.resolveMelbetGame(lookup, forceRefresh);
    if (!resolved) return null;

    const feedType = resolved.isLive ? 'LiveFeed' : 'LineFeed';
    const path =
      `/service-api/${feedType}/GetGameZip?id=${encodeURIComponent(String(resolved.gameId))}` +
      `&lng=en&cfview=0&isSubGames=true&GroupEvents=true&allEventsGroupSubGames=true&countevents=2500`;

    let gz = await this.fetchMelbetJson<{ Value?: any }>(path);
    // Fallback to LineFeed if LiveFeed returned empty or vice-versa
    if (!gz?.Value?.GE) {
      const altFeedType = resolved.isLive ? 'LineFeed' : 'LiveFeed';
      const altPath =
        `/service-api/${altFeedType}/GetGameZip?id=${encodeURIComponent(String(resolved.gameId))}` +
        `&lng=en&cfview=0&isSubGames=true&GroupEvents=true&allEventsGroupSubGames=true&countevents=2500`;
      gz = await this.fetchMelbetJson<{ Value?: any }>(altPath);
    }

    if (!gz?.Value) return null;
    return this.parseGameZipToOdds(gz.Value, resolved.gameId, lookup);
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
    }
  ): Promise<ScrapedMarketOdds | null> {
    const cleanId = String(matchId || '').replace(/^fs_/, '').replace(/^hist_/, '').trim();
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
        const dbFixture = db.getFixtureById(cleanId);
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

      if (!homeTeam || !awayTeam) {
        return null;
      }

      const result = await this.fetchAllMarketsForFixture(
        {
          matchId: cleanId,
          homeTeam,
          awayTeam,
          matchDate,
          kickOffTime,
          timestamp,
          leagueName,
          status,
        },
        Boolean(options?.forceRefresh)
      );

      if (!result) return null;

      if (isSqliteEnabled() && !options?.skipDbSave) {
        return db.saveMatchOddsCache(cleanId, result) || result;
      }

      return result;
    } catch {
      return null;
    }
  }

  /**
   * Prefetches and persists Melbet pre-match market odds across all market types into SQLite
   * (match_odds_cache & upcoming_fixtures) with tiered kickoff-proximity TTL refreshes so
   * closing/opening line steam deltas populate accurately prior to kickoff.
   */
  async prefetchOddsForUpcomingFixtures(
    upcoming: Fixture[],
    limit = 200,
    concurrency = 6,
    onProgress?: (processed: number, total: number, fetchedCount: number) => void,
    options?: { forceRefreshAll?: boolean }
  ): Promise<number> {
    if (!isScrapingEnabled() || !isSqliteEnabled() || !upcoming || upcoming.length === 0) return 0;

    const existingOddsMap = db.getAllMatchOddsCache();
    const nowMs = Date.now();
    const forceRefreshAll = options?.forceRefreshAll ?? (limit === 0);

    // Hydrate any already-cached Melbet odds onto incoming fixtures first
    for (const f of upcoming) {
      const cleanId = f.id.replace(/^fs_/, '').replace(/^hist_/, '').trim();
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
        const cleanId = f.id.replace(/^fs_/, '').replace(/^hist_/, '').trim();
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
        if (!isMissing && !isExpired && !forceRefreshAll) return null;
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

    if (candidates.length === 0) return 0;

    // Preload top listing games in bulk once before processing the candidate batches
    await this.getTopListingGames().catch(() => []);

    let fetchedCount = 0;
    let processedCount = 0;
    const pendingBatch: Array<{ fixtureId: string; odds: ScrapedMarketOdds }> = [];
    const candidateByCleanId = new Map<string, Fixture>();
    const safeConcurrency = Math.max(1, Math.min(runtimeConstraints.scraperMaxConcurrency, concurrency));

    const flushPendingBatch = () => {
      if (pendingBatch.length === 0 || !isSqliteEnabled()) return;
      const batchToSave = pendingBatch.splice(0, pendingBatch.length);
      try {
        const mergedMap = db.saveMatchOddsBatch(batchToSave);
        const fixturesToSaveValueEdge: Fixture[] = [];
        for (const [cleanId, mergedOdds] of mergedMap.entries()) {
          const target = candidateByCleanId.get(cleanId);
          if (target) {
            target.marketOdds = mergedOdds;
            if (target.prediction) {
              fixturesToSaveValueEdge.push(target);
              continue;
            }
          }
          const predictedFixture = predictionsDb.getPredictionById(cleanId);
          if (predictedFixture && predictedFixture.prediction) {
            predictedFixture.marketOdds = mergedOdds;
            fixturesToSaveValueEdge.push(predictedFixture);
          }
        }
        if (fixturesToSaveValueEdge.length > 0) {
          valueEdgeDb.saveValueEdgeRecommendations(fixturesToSaveValueEdge);
        }
      } catch (err: any) {
        console.warn('[MelbetOddsService] Non-fatal batch save notice:', err?.message);
      }
    };

    for (let i = 0; i < candidates.length; i += safeConcurrency) {
      if (!isScrapingEnabled() || !isSqliteEnabled()) break;
      const slice = candidates.slice(i, i + safeConcurrency);
      const results = await Promise.all(
        slice.map(async (f) => {
          if (!isScrapingEnabled() || !isSqliteEnabled()) {
            return { fixture: f, cleanId: f.id, odds: null };
          }
          const cleanId = f.id.replace(/^fs_/, '').replace(/^hist_/, '').trim();
          const odds = await this.fetchMatchOdds(cleanId, {
            homeTeam: f.homeTeam,
            awayTeam: f.awayTeam,
            matchDate: f.matchDate,
            kickOffTime: f.kickOffTime,
            timestamp: f.timestamp,
            leagueName: f.leagueName || f.league,
            status: f.status,
            forceRefresh: true,
            skipDbSave: true,
          }).catch(() => null);
          return { fixture: f, cleanId, odds };
        })
      );

      processedCount += slice.length;

      for (const { fixture, cleanId, odds } of results) {
        if (odds) {
          fixture.marketOdds = odds;
          candidateByCleanId.set(cleanId, fixture);
          pendingBatch.push({ fixtureId: cleanId, odds });
          fetchedCount++;
        }
      }

      // Periodically commit to SQLite every 24+ matches so progress is durable
      if (pendingBatch.length >= 24) {
        flushPendingBatch();
      }

      // Notify caller of live progress
      if (onProgress) {
        try {
          onProgress(processedCount, candidates.length, fetchedCount);
        } catch {}
      }

      // Cooperative yield to keep Node.js event loop responsive
      await new Promise((resolve) => setImmediate(resolve));
    }

    // Flush any remaining matches
    flushPendingBatch();

    loggerService.addLog({
      level: 'SUCCESS',
      category: 'SCRAPER',
      source: 'MelbetOdds',
      message: `Scraped & persisted Melbet all-markets odds for ${fetchedCount}/${candidates.length} upcoming fixtures into SQLite`,
      details: { fetchedCount, totalAttempted: candidates.length, totalCached: existingOddsMap.size + fetchedCount },
    });

    return fetchedCount;
  }
}

export const melbetOddsService = new MelbetOddsService();
