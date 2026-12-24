import {
  formatFavoriteLeagueDisplayName,
  isFavoriteLeagueMatch,
  parseLeagueCountryAndName,
} from './favoriteLeagues.js';
import { cleanStr, matchesLeague } from './leagueMapper.js';
import type { LeagueOptionDTO, LeaguePerformanceRankingsResponse } from './types.js';

export interface TopWinningLeagueInput {
  code?: string;
  name: string;
  country?: string;
  won: number;
  lost: number;
  voidCount?: number;
}

export interface TopWinningLeagueStat {
  code: string;
  name: string;
  country?: string;
  won: number;
  lost: number;
  voidCount: number;
  settled: number;
  winRate: number;
  lossRate: number;
  wilsonScore: number;
  lossWilsonScore: number;
  isTopWinning: boolean;
  topWinningRank?: number;
  isMostLosing: boolean;
  mostLosingRank?: number;
}

export interface TopWinningLeagueRef {
  code?: string;
  name: string;
  country?: string;
  won: number;
  lost: number;
  settled: number;
  winRate: number;
  topWinningRank: number;
}

export interface MostLosingLeagueRef {
  code?: string;
  name: string;
  country?: string;
  won: number;
  lost: number;
  settled: number;
  lossRate: number;
  mostLosingRank: number;
}

/**
 * Wilson lower-bound score (z = 1.28 ~ 90% one-sided confidence) to rank
 * leagues by prediction history win/loss rate while factoring in sample size.
 */
export function computeWilsonLowerBound(
  count: number,
  settled: number,
  z = 1.28
): number {
  if (!Number.isFinite(count) || !Number.isFinite(settled) || settled <= 0 || count <= 0) {
    return 0;
  }
  const p = Math.min(1, Math.max(0, count / settled));
  const z2 = z * z;
  const denom = 1 + z2 / settled;
  const center = p + z2 / (2 * settled);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * settled)) / settled);
  return Math.max(0, Number(((center - margin) / denom).toFixed(6)));
}

/**
 * Computes win-rate & loss-rate Wilson confidence rankings across leagues from historical
 * evaluation outcomes and marks up to `maxTopCount` Top Winning and Most Losing leagues.
 */
export function rankTopWinningLeagues<T extends TopWinningLeagueInput>(
  items: T[],
  maxTopCount = 15
): Array<T & TopWinningLeagueStat> {
  const enriched: Array<T & TopWinningLeagueStat> = items.map((item) => {
    const won = Math.max(0, Number(item.won || 0));
    const lost = Math.max(0, Number(item.lost || 0));
    const voidCount = Math.max(0, Number(item.voidCount || 0));
    const settled = won + lost;
    const winRate = settled > 0 ? Number(((won / settled) * 100).toFixed(1)) : 0;
    const lossRate = settled > 0 ? Number(((lost / settled) * 100).toFixed(1)) : 0;
    const wilsonScore = computeWilsonLowerBound(won, settled, 1.28);
    const lossWilsonScore = computeWilsonLowerBound(lost, settled, 1.28);

    return {
      ...item,
      code: String(item.code || item.name || '').trim(),
      name: String(item.name || item.code || 'Unknown League').trim(),
      country: item.country,
      won,
      lost,
      voidCount,
      settled,
      winRate,
      lossRate,
      wilsonScore,
      lossWilsonScore,
      isTopWinning: false,
      topWinningRank: undefined,
      isMostLosing: false,
      mostLosingRank: undefined,
    };
  });

  // 1. Rank Top Winning Leagues
  const winEligible = enriched.filter((entry) => entry.settled > 0 && entry.won > 0);
  if (winEligible.length > 0) {
    const strongPool = winEligible.filter(
      (entry) => entry.settled >= 3 && entry.winRate >= 55 && entry.won > entry.lost
    );

    let winPool: Array<T & TopWinningLeagueStat>;
    if (strongPool.length >= 3) {
      winPool = strongPool;
    } else {
      const positiveWinningPool = winEligible.filter(
        (entry) => entry.winRate >= 55 && entry.won > entry.lost
      );
      if (positiveWinningPool.length > 0) {
        winPool = positiveWinningPool;
      } else {
        const halfOrBetterPool = winEligible.filter(
          (entry) => entry.winRate >= 50 && entry.won >= entry.lost
        );
        if (halfOrBetterPool.length > 0) {
          winPool = halfOrBetterPool;
        } else {
          winPool = winEligible.slice(0, Math.min(5, winEligible.length));
        }
      }
    }

    const sortedWinPool = winPool
      .slice()
      .sort((a, b) => {
        const wilsonDiff = b.wilsonScore - a.wilsonScore;
        if (Math.abs(wilsonDiff) > 1e-6) return wilsonDiff;
        if (b.won !== a.won) return b.won - a.won;
        if (b.winRate !== a.winRate) return b.winRate - a.winRate;
        if (b.settled !== a.settled) return b.settled - a.settled;
        return a.name.localeCompare(b.name);
      })
      .slice(0, Math.max(1, maxTopCount));

    sortedWinPool.forEach((entry, idx) => {
      entry.isTopWinning = true;
      entry.topWinningRank = idx + 1;
    });
  }

  // 2. Rank Most Losing Leagues (strictly non-winning / losing leagues, mutually exclusive with Top Winning)
  const lossEligible = enriched.filter(
    (entry) => entry.settled > 0 && entry.lost > 0 && !entry.isTopWinning
  );
  if (lossEligible.length > 0) {
    const strongLosingPool = lossEligible.filter(
      (entry) => entry.settled >= 3 && entry.lossRate >= 55 && entry.lost > entry.won
    );

    let lossPool: Array<T & TopWinningLeagueStat> = [];
    if (strongLosingPool.length >= 3) {
      lossPool = strongLosingPool;
    } else {
      const clearLosingPool = lossEligible.filter(
        (entry) => entry.lossRate >= 55 && entry.lost > entry.won
      );
      if (clearLosingPool.length > 0) {
        lossPool = clearLosingPool;
      } else {
        const halfOrMoreLossPool = lossEligible.filter(
          (entry) => entry.lossRate >= 50 && entry.lost >= entry.won
        );
        if (halfOrMoreLossPool.length > 0) {
          lossPool = halfOrMoreLossPool;
        }
      }
    }

    const sortedLossPool = lossPool
      .slice()
      .sort((a, b) => {
        const wilsonDiff = b.lossWilsonScore - a.lossWilsonScore;
        if (Math.abs(wilsonDiff) > 1e-6) return wilsonDiff;
        if (b.lost !== a.lost) return b.lost - a.lost;
        if (b.lossRate !== a.lossRate) return b.lossRate - a.lossRate;
        if (b.settled !== a.settled) return b.settled - a.settled;
        return a.name.localeCompare(b.name);
      })
      .slice(0, Math.max(1, maxTopCount));

    sortedLossPool.forEach((entry, idx) => {
      entry.isMostLosing = true;
      entry.mostLosingRank = idx + 1;
    });
  }

  return enriched;
}

export function extractTopWinningRefs<T extends TopWinningLeagueStat>(
  ranked: T[]
): TopWinningLeagueRef[] {
  return ranked
    .filter((entry) => entry.isTopWinning && entry.topWinningRank !== undefined)
    .slice()
    .sort((a, b) => (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999))
    .map((entry) => ({
      code: entry.code,
      name: entry.name,
      country: entry.country,
      won: entry.won,
      lost: entry.lost,
      settled: entry.settled,
      winRate: entry.winRate,
      topWinningRank: entry.topWinningRank!,
    }));
}

export function extractMostLosingRefs<T extends TopWinningLeagueStat>(
  ranked: T[]
): MostLosingLeagueRef[] {
  return ranked
    .filter((entry) => entry.isMostLosing && entry.mostLosingRank !== undefined)
    .slice()
    .sort((a, b) => (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999))
    .map((entry) => ({
      code: entry.code,
      name: entry.name,
      country: entry.country,
      won: entry.won,
      lost: entry.lost,
      settled: entry.settled,
      lossRate: entry.lossRate,
      mostLosingRank: entry.mostLosingRank!,
    }));
}

const GENERIC_REF_COUNTRIES = new Set(['global', 'international', 'world']);

function cleanNonGenericCountry(country?: string): string {
  const c = cleanStr(country || '');
  return c && !GENERIC_REF_COUNTRIES.has(c) ? c : '';
}

export function isLeagueRefMatch(
  ref: { code?: string; name: string; country?: string },
  leagueCode?: string,
  leagueName?: string,
  explicitCountry?: string
): boolean {
  const parsedRef = parseLeagueCountryAndName(ref.name, ref.country, ref.code);
  const parsedTarget = parseLeagueCountryAndName(leagueName, explicitCountry, leagueCode);
  const refCountry = cleanNonGenericCountry(parsedRef.country);
  const targetCountry = cleanNonGenericCountry(parsedTarget.country);

  // Explicit conflicting countries never match (e.g. England: Premier League vs Ukraine: Premier League)
  if (refCountry && targetCountry && refCountry !== targetCountry) {
    return false;
  }

  if (
    isFavoriteLeagueMatch(
      {
        code: ref.code || parsedRef.name,
        name: parsedRef.name,
        country: parsedRef.country,
      },
      leagueCode,
      leagueName,
      explicitCountry
    )
  ) {
    return true;
  }

  // Country-qualified full name check (safe even for common league names like "Premier League")
  if (parsedRef.country && parsedRef.name) {
    const combined = `${parsedRef.country}: ${parsedRef.name}`;
    if (matchesLeague(leagueCode, leagueName, combined)) {
      return true;
    }
  }

  // When both share the same explicit country (or neither has a country), allow exact name/code checks
  const cLeague = leagueCode ? cleanStr(leagueCode) : '';
  const cTargetFullName = leagueName ? cleanStr(leagueName) : '';
  const cTargetShortName = parsedTarget.name ? cleanStr(parsedTarget.name) : '';
  const cRefCode = ref.code ? cleanStr(ref.code) : '';
  const cRefShortName = parsedRef.name ? cleanStr(parsedRef.name) : '';

  if (cRefCode && (cLeague === cRefCode || cTargetFullName === cRefCode)) return true;
  if (!refCountry || !targetCountry || refCountry === targetCountry) {
    if (cRefShortName && (cLeague === cRefShortName || cTargetShortName === cRefShortName || cTargetFullName === cRefShortName)) {
      return true;
    }
    if (!refCountry && parsedRef.name && matchesLeague(leagueCode, leagueName, parsedRef.name)) {
      return true;
    }
  }

  return false;
}

export function matchesTopWinningLeagueRefs(
  leagueCode: string | undefined,
  leagueName: string | undefined,
  refs: Array<Pick<TopWinningLeagueRef, 'code' | 'name' | 'country'>>,
  explicitCountry?: string
): boolean {
  if (!refs || refs.length === 0) return false;
  return refs.some((ref) =>
    isLeagueRefMatch(ref, leagueCode, leagueName, explicitCountry)
  );
}

export function matchesMostLosingLeagueRefs(
  leagueCode: string | undefined,
  leagueName: string | undefined,
  refs: Array<Pick<MostLosingLeagueRef, 'code' | 'name' | 'country'>>,
  explicitCountry?: string
): boolean {
  if (!refs || refs.length === 0) return false;
  return refs.some((ref) =>
    isLeagueRefMatch(ref, leagueCode, leagueName, explicitCountry)
  );
}

export interface ManualLeagueRankingOverrideEntry {
  leagueKey: string;
  leagueCode: string;
  leagueName: string;
  country?: string;
  tier: 'TOP_WINNING' | 'MOST_LOSING' | 'NEUTRAL';
  updatedAt: string;
}

export function matchesManualLeagueOverride(
  ov: Pick<ManualLeagueRankingOverrideEntry, 'leagueKey' | 'leagueCode' | 'leagueName' | 'country'>,
  code?: string,
  name?: string,
  country?: string
): boolean {
  const parsedOv = parseLeagueCountryAndName(ov.leagueName, ov.country, ov.leagueCode);
  const parsedTarget = parseLeagueCountryAndName(name, country, code);
  const cOvCountry = cleanNonGenericCountry(parsedOv.country);
  const cCountry = cleanNonGenericCountry(parsedTarget.country);
  // If both entries specify countries and they disagree, they are never the same league
  if (cOvCountry && cCountry && cOvCountry !== cCountry) {
    return false;
  }

  if (
    isFavoriteLeagueMatch(
      {
        code: ov.leagueCode || parsedOv.name,
        name: parsedOv.name,
        country: parsedOv.country,
      },
      code,
      parsedTarget.name,
      parsedTarget.country
    )
  ) {
    return true;
  }

  const cOvName = cleanStr(parsedOv.name || '');
  const cName = cleanStr(parsedTarget.name || '');
  if (cOvName && cName && cOvName === cName && (!cOvCountry || !cCountry || cOvCountry === cCountry)) {
    return true;
  }

  const cOvCode = cleanStr(ov.leagueCode || '');
  const cCode = cleanStr(code || '');
  if (cOvCode && cCode && cOvCode === cCode) {
    return true;
  }

  return false;
}

/**
 * Applies persisted manual league tier overrides on top of the Wilson lower-bound
 * ranking output. Keeps Top Winning and Most Losing strictly mutually exclusive
 * with sequential 1..N ranks, and preserves algorithm ordering within each tier.
 */
export function applyManualLeagueRankingOverrides<
  T extends {
    code: string;
    name: string;
    country?: string;
    wilsonScore: number;
    lossWilsonScore: number;
    isTopWinning: boolean;
    topWinningRank?: number;
    isMostLosing: boolean;
    mostLosingRank?: number;
    manualOverride?: 'TOP_WINNING' | 'MOST_LOSING' | 'NEUTRAL';
  }
>(
  items: T[],
  overrides: ManualLeagueRankingOverrideEntry[]
): Array<T & { manualOverride?: 'TOP_WINNING' | 'MOST_LOSING' | 'NEUTRAL' }> {
  if (!overrides || overrides.length === 0) {
    return items;
  }

  for (const item of items) {
    const matched = overrides.find((ov) =>
      matchesManualLeagueOverride(ov, item.code, item.name, item.country)
    );
    if (!matched) continue;
    item.manualOverride = matched.tier;
    if (matched.tier === 'TOP_WINNING') {
      item.isTopWinning = true;
      item.isMostLosing = false;
      item.mostLosingRank = undefined;
    } else if (matched.tier === 'MOST_LOSING') {
      item.isMostLosing = true;
      item.isTopWinning = false;
      item.topWinningRank = undefined;
    } else {
      item.isTopWinning = false;
      item.topWinningRank = undefined;
      item.isMostLosing = false;
      item.mostLosingRank = undefined;
    }
  }

  const topWinning = items
    .filter((i) => i.isTopWinning)
    .sort((a, b) => {
      const aAuto = a.manualOverride !== 'TOP_WINNING';
      const bAuto = b.manualOverride !== 'TOP_WINNING';
      if (aAuto !== bAuto) return aAuto ? -1 : 1;
      if (aAuto && bAuto) {
        return (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999);
      }
      const wDiff = b.wilsonScore - a.wilsonScore;
      if (Math.abs(wDiff) > 1e-6) return wDiff;
      return a.name.localeCompare(b.name);
    });
  topWinning.forEach((item, idx) => {
    item.topWinningRank = idx + 1;
  });

  const mostLosing = items
    .filter((i) => i.isMostLosing && !i.isTopWinning)
    .sort((a, b) => {
      const aAuto = a.manualOverride !== 'MOST_LOSING';
      const bAuto = b.manualOverride !== 'MOST_LOSING';
      if (aAuto !== bAuto) return aAuto ? -1 : 1;
      if (aAuto && bAuto) {
        return (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999);
      }
      const wDiff = b.lossWilsonScore - a.lossWilsonScore;
      if (Math.abs(wDiff) > 1e-6) return wDiff;
      return a.name.localeCompare(b.name);
    });
  mostLosing.forEach((item, idx) => {
    item.mostLosingRank = idx + 1;
  });

  return items;
}

/**
 * Overlays canonical persisted league rankings onto a leagues catalog.
 * - Strips stale Top Winning / Most Losing flags from leagues no longer ranked
 * - Applies persisted flags, sequential ranks, and combined W-L telemetry
 * - Appends ranked entries (including 0-match manual additions) missing from the base catalog
 */
export function syncCatalogWithPersistedRankings(
  catalog: LeagueOptionDTO[],
  rankingsData: LeaguePerformanceRankingsResponse | null | undefined
): LeagueOptionDTO[] {
  if (!rankingsData || !rankingsData.success || rankingsData.sqliteBlocked) {
    return catalog;
  }

  const persisted = Array.isArray(rankingsData.rankings) ? rankingsData.rankings : [];
  const consumedKeys = new Set<string>();

  const findPersistedMatch = (entry: LeagueOptionDTO) => {
    const entryCodeLower = String(entry.code || '').trim().toLowerCase();
    // 1. Prefer exact code match
    if (entryCodeLower) {
      const byExactCode = persisted.find(
        (r) => String(r.leagueCode || '').trim().toLowerCase() === entryCodeLower
      );
      if (byExactCode) return byExactCode;
    }

    // 2. Country-safe structural match (prefer ranked rows over neutral rows if both match)
    const candidates = persisted.filter((r) =>
      isLeagueRefMatch(
        { code: r.leagueCode, name: r.leagueName, country: r.country },
        entry.code,
        entry.name,
        entry.country
      )
    );
    if (candidates.length === 0) return undefined;
    return (
      candidates.find((c) => !consumedKeys.has(c.leagueKey) && (c.isTopWinning || c.isMostLosing)) ||
      candidates.find((c) => !consumedKeys.has(c.leagueKey)) ||
      candidates[0]
    );
  };

  const synced: LeagueOptionDTO[] = catalog.map((entry) => {
    const matched = findPersistedMatch(entry);
    if (!matched) {
      return {
        ...entry,
        isTopWinning: false,
        topWinningRank: undefined,
        isMostLosing: false,
        mostLosingRank: undefined,
      };
    }

    consumedKeys.add(matched.leagueKey);
    const claimRank = matched.isTopWinning || matched.isMostLosing;

    return {
      ...entry,
      isTopWinning: Boolean(matched.isTopWinning),
      topWinningRank: matched.isTopWinning ? matched.topWinningRank : undefined,
      isMostLosing: Boolean(matched.isMostLosing),
      mostLosingRank: matched.isMostLosing ? matched.mostLosingRank : undefined,
      ...(claimRank || matched.settledCount > 0
        ? {
            historyWon: matched.totalWon,
            historyLost: matched.totalLost,
            historySettled: matched.settledCount,
            historyWinRate: matched.winRate,
            historyLossRate: matched.lossRate,
          }
        : {}),
    };
  });

  // Append ranked leagues (e.g. manual additions or custom leagues) not in the base catalog
  for (const r of persisted) {
    if (!r.isTopWinning && !r.isMostLosing) continue;
    if (consumedKeys.has(r.leagueKey)) continue;
    const alreadyInCatalog = synced.some((entry) =>
      isLeagueRefMatch(
        { code: r.leagueCode, name: r.leagueName, country: r.country },
        entry.code,
        entry.name,
        entry.country
      )
    );
    if (alreadyInCatalog) {
      consumedKeys.add(r.leagueKey);
      continue;
    }

    const parsed = parseLeagueCountryAndName(r.leagueName, r.country, r.leagueCode);
    synced.push({
      code: r.leagueCode || formatFavoriteLeagueDisplayName({ code: r.leagueCode, name: parsed.name, country: parsed.country }) || r.leagueName,
      name: parsed.name || r.leagueName,
      country: parsed.country || r.country || 'International',
      isTopWinning: Boolean(r.isTopWinning),
      topWinningRank: r.isTopWinning ? r.topWinningRank : undefined,
      isMostLosing: Boolean(r.isMostLosing),
      mostLosingRank: r.isMostLosing ? r.mostLosingRank : undefined,
      historyWon: r.totalWon,
      historyLost: r.totalLost,
      historySettled: r.settledCount,
      historyWinRate: r.winRate,
      historyLossRate: r.lossRate,
    });
    consumedKeys.add(r.leagueKey);
  }

  return synced;
}

