import { useEffect, useState } from 'react';
import { FavoriteLeagueEntry } from './types.js';
import { cleanStr, getSlugForCode } from './leagueMapper.js';

export const FAVORITE_LEAGUES_STORAGE_KEY = 'apex_favorite_leagues_v1';
const FAVORITE_LEAGUES_EVENT = 'apex:favorite-leagues-updated';

const SENTINEL_CODES = new Set([
  '',
  'all',
  'other',
  'other_competition',
  'unknown',
  'unknown_league',
  'favorites',
  'top_winning',
  'exclude_losing',
  'most_losing',
]);

const GENERIC_COUNTRIES = new Set([
  'global',
  'international',
  'world',
]);

// Strictly exact canonical IDs for leagues known under both short code and Flashscore slug.
// Never uses substring matching so leagues like Premier League 2, LaLiga2, or Austria Bundesliga stay distinct.
const EXACT_CANONICAL_LEAGUE_IDS: Record<string, string> = {
  e0: 'england_premier_league',
  eng_pl: 'england_premier_league',
  england_premier_league: 'england_premier_league',
  e1: 'england_championship',
  england_championship: 'england_championship',
  sp1: 'spain_la_liga',
  esp_ll: 'spain_la_liga',
  spain_la_liga: 'spain_la_liga',
  spain_laliga: 'spain_la_liga',
  d1: 'germany_bundesliga',
  ger_bl: 'germany_bundesliga',
  germany_bundesliga: 'germany_bundesliga',
  d2: 'germany_2_bundesliga',
  germany_2_bundesliga: 'germany_2_bundesliga',
  d3: 'germany_3_liga',
  germany_3_liga: 'germany_3_liga',
  i1: 'italy_serie_a',
  ita_sa: 'italy_serie_a',
  italy_serie_a: 'italy_serie_a',
  f1: 'france_ligue_1',
  fra_l1: 'france_ligue_1',
  france_ligue_1: 'france_ligue_1',
  n1: 'netherlands_eredivisie',
  nl1: 'netherlands_eredivisie',
  netherlands_eredivisie: 'netherlands_eredivisie',
  p1: 'portugal_primeira_liga',
  po1: 'portugal_primeira_liga',
  portugal_primeira_liga: 'portugal_primeira_liga',
  portugal_liga_portugal: 'portugal_primeira_liga',

  be1: 'belgium_jupiler_pro_league',
  belgium_jupiler_pro_league: 'belgium_jupiler_pro_league',
  bel2: 'belgium_challenger_pro_league',
  belgium_challenger_pro_league: 'belgium_challenger_pro_league',
  alg1: 'algeria_ligue_1',
  algeria_ligue_1: 'algeria_ligue_1',
  arg1: 'argentina_liga_profesional_clausura',
  argentina_liga_profesional_clausura: 'argentina_liga_profesional_clausura',
  aus1: 'australia_a_league',
  australia_a_league: 'australia_a_league',
  se1: 'sweden_allsvenskan',
  sweden_allsvenskan: 'sweden_allsvenskan',
  a1: 'austria_bundesliga',
  austria_bundesliga: 'austria_bundesliga',
  tur1: 'turkey_super_lig',
  turkey_super_lig: 'turkey_super_lig',
  sco1: 'scotland_premiership',
  scotland_premiership: 'scotland_premiership',
  ucl: 'europe_champions_league',
  eur_cl: 'europe_champions_league',
  europe_champions_league_league_phase: 'europe_champions_league',
  europe_uefa_champions_league: 'europe_champions_league',
  europe_champions_league: 'europe_champions_league',
  uefa_champions_league: 'europe_champions_league',
  uel: 'europe_europa_league',
  eur_el: 'europe_europa_league',
  europe_europa_league_league_phase: 'europe_europa_league',
  europe_uefa_europa_league: 'europe_europa_league',
  europe_europa_league: 'europe_europa_league',
  uefa_europa_league: 'europe_europa_league',
  uecl: 'europe_conference_league',
  ucol: 'europe_conference_league',
  eur_ecl: 'europe_conference_league',
  europe_uefa_conference_league: 'europe_conference_league',
  europe_conference_league: 'europe_conference_league',
  europe_europa_conference_league: 'europe_conference_league',
  uefa_conference_league: 'europe_conference_league',
};

let inMemoryFavorites: FavoriteLeagueEntry[] | null = null;
let hasLocalMutation = false;

function canonicalizeLeagueId(raw?: string): string {
  if (!raw) return '';
  const cleaned = cleanStr(raw);
  if (!cleaned || SENTINEL_CODES.has(cleaned)) return '';
  if (EXACT_CANONICAL_LEAGUE_IDS[cleaned]) {
    return EXACT_CANONICAL_LEAGUE_IDS[cleaned];
  }
  const slug = cleanStr(getSlugForCode(raw));
  if (slug && !SENTINEL_CODES.has(slug)) {
    return EXACT_CANONICAL_LEAGUE_IDS[slug] || slug;
  }
  return cleaned;
}

function normalizeCountry(country?: string): string {
  const cleaned = country ? cleanStr(country) : '';
  if (!cleaned || GENERIC_COUNTRIES.has(cleaned)) return '';
  return cleaned;
}

export function parseLeagueCountryAndName(
  rawName?: string,
  explicitCountry?: string,
  fallbackCode?: string
): { name: string; country?: string } {
  const trimmed = String(rawName || fallbackCode || '').trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const suffix = trimmed.slice(colonIdx + 1).trim();
    if (suffix) {
      return {
        country: explicitCountry?.trim() || prefix,
        name: suffix,
      };
    }
  }
  return {
    name: trimmed,
    country: explicitCountry?.trim() || undefined,
  };
}

export function formatFavoriteLeagueDisplayName(entry: {
  name: string;
  country?: string;
  code?: string;
}): string {
  const name = (entry.name || entry.code || '').trim();
  const country = (entry.country || '').trim();
  if (
    country &&
    !GENERIC_COUNTRIES.has(cleanStr(country)) &&
    !name.toLowerCase().startsWith(country.toLowerCase())
  ) {
    return `${country}: ${name}`;
  }
  return name;
}

function sanitizeFavoriteEntry(raw: any): FavoriteLeagueEntry | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const val = raw.trim();
    if (!val || SENTINEL_CODES.has(cleanStr(val))) return null;
    const parsed = parseLeagueCountryAndName(val);
    return {
      code: val,
      name: parsed.name,
      country: parsed.country,
      addedAt: Date.now(),
    };
  }
  if (typeof raw !== 'object') return null;
  const rawCode = String(raw.code || '').trim();
  const rawName = String(raw.name || rawCode || '').trim();
  const parsed = parseLeagueCountryAndName(rawName, raw.country, rawCode);
  const fullName = formatFavoriteLeagueDisplayName({
    name: parsed.name,
    country: parsed.country,
  });
  const cleanRawCode = cleanStr(rawCode);
  const safeCode =
    cleanRawCode && !SENTINEL_CODES.has(cleanRawCode)
      ? rawCode
      : cleanStr(fullName) || parsed.name;

  if (!safeCode || SENTINEL_CODES.has(cleanStr(safeCode))) return null;

  return {
    code: safeCode,
    name: parsed.name || safeCode,
    country: parsed.country,
    addedAt: typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
  };
}

function readFromStorage(): FavoriteLeagueEntry[] {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return inMemoryFavorites || [];
  }
  try {
    const raw = localStorage.getItem(FAVORITE_LEAGUES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const list: FavoriteLeagueEntry[] = [];
    for (const item of parsed) {
      const clean = sanitizeFavoriteEntry(item);
      if (clean && !list.some((existing) => isSameFavoriteEntry(existing, clean))) {
        list.push(clean);
      }
    }
    return list;
  } catch {
    return [];
  }
}

function writeToStorage(entries: FavoriteLeagueEntry[]): void {
  inMemoryFavorites = entries;
  if (typeof window === 'undefined') return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FAVORITE_LEAGUES_STORAGE_KEY, JSON.stringify(entries));
    }
  } catch {
    // Ignore storage quota errors
  }
  window.dispatchEvent(new CustomEvent(FAVORITE_LEAGUES_EVENT));
}

export function isSameFavoriteEntry(a: FavoriteLeagueEntry, b: FavoriteLeagueEntry): boolean {
  return isFavoriteLeagueMatch(a, b.code, b.name, b.country);
}

export function getFavoriteLeagues(): FavoriteLeagueEntry[] {
  if (inMemoryFavorites === null) {
    inMemoryFavorites = readFromStorage();
  }
  return inMemoryFavorites;
}

export function setFavoriteLeagues(entries: FavoriteLeagueEntry[], markMutated = true): FavoriteLeagueEntry[] {
  if (markMutated) hasLocalMutation = true;
  const deduped: FavoriteLeagueEntry[] = [];
  for (const item of entries) {
    const clean = sanitizeFavoriteEntry(item);
    if (clean && !deduped.some((existing) => isSameFavoriteEntry(existing, clean))) {
      deduped.push(clean);
    }
  }
  writeToStorage(deduped);
  return deduped;
}

/**
 * Hydrates client favorites from server EngineSettings when client storage has not been initialized
 * or mutated locally in this session.
 */
export function syncFavoriteLeaguesFromSettings(serverFavorites?: FavoriteLeagueEntry[] | null): FavoriteLeagueEntry[] {
  if (!Array.isArray(serverFavorites)) return getFavoriteLeagues();

  const hasStoredKey =
    typeof localStorage !== 'undefined' && localStorage.getItem(FAVORITE_LEAGUES_STORAGE_KEY) !== null;

  if (hasLocalMutation || hasStoredKey) {
    return getFavoriteLeagues();
  }

  return setFavoriteLeagues(serverFavorites, false);
}

export function isFavoriteLeagueMatch(
  fav: Pick<FavoriteLeagueEntry, 'code' | 'name' | 'country'>,
  leagueCode?: string,
  leagueName?: string,
  explicitCountry?: string
): boolean {
  const favParsed = parseLeagueCountryAndName(fav.name, fav.country, fav.code);
  const itemParsed = parseLeagueCountryAndName(leagueName, explicitCountry, leagueCode);

  const favCountry = normalizeCountry(favParsed.country);
  const itemCountry = normalizeCountry(itemParsed.country);

  // Explicit conflicting countries never match (e.g. England: Premier League vs Ukraine: Premier League)
  if (favCountry && itemCountry && favCountry !== itemCountry) {
    return false;
  }

  const favCodeCanon = canonicalizeLeagueId(fav.code);
  const itemCodeCanon = canonicalizeLeagueId(leagueCode);

  if (favCodeCanon && itemCodeCanon && favCodeCanon === itemCodeCanon) {
    return true;
  }

  const favFullDisplay = formatFavoriteLeagueDisplayName(favParsed);
  const itemFullDisplay = formatFavoriteLeagueDisplayName(itemParsed);

  const favFullCanon = canonicalizeLeagueId(favFullDisplay);
  const itemFullCanon = canonicalizeLeagueId(itemFullDisplay);

  if (favFullCanon && itemFullCanon && favFullCanon === itemFullCanon) {
    return true;
  }

  // Match code against full display canonical (e.g. fav.code = 'E0' vs item without code 'England: Premier League')
  if (favCodeCanon && itemFullCanon && favCodeCanon === itemFullCanon) {
    return true;
  }
  if (itemCodeCanon && favFullCanon && itemCodeCanon === favFullCanon) {
    return true;
  }

  // Same explicit country + exact league name match
  if (favCountry && itemCountry && favCountry === itemCountry) {
    const favNameClean = cleanStr(favParsed.name);
    const itemNameClean = cleanStr(itemParsed.name);
    if (favNameClean && itemNameClean && favNameClean === itemNameClean) {
      return true;
    }
  }

  // When neither side carries a country prefix/field, require exact cleaned name match
  if (!favCountry && !itemCountry) {
    const favNameClean = cleanStr(favParsed.name);
    const itemNameClean = cleanStr(itemParsed.name);
    if (favNameClean && itemNameClean && favNameClean === itemNameClean) {
      return true;
    }
  }

  return false;
}

export function isLeagueFavorited(
  leagueCode?: string,
  leagueName?: string,
  favorites?: FavoriteLeagueEntry[],
  explicitCountry?: string
): boolean {
  const list = favorites ?? getFavoriteLeagues();
  if (!list || list.length === 0) return false;
  return list.some((fav) => isFavoriteLeagueMatch(fav, leagueCode, leagueName, explicitCountry));
}

export function matchesAnyFavoriteLeague(
  leagueCode: string | undefined,
  leagueName: string | undefined,
  favorites: Array<string | Pick<FavoriteLeagueEntry, 'code' | 'name' | 'country'>>
): boolean {
  if (!favorites || favorites.length === 0) return false;
  return favorites.some((fav) => {
    if (typeof fav === 'string') {
      const parsed = parseLeagueCountryAndName(fav);
      return isFavoriteLeagueMatch(
        { code: fav, name: parsed.name, country: parsed.country },
        leagueCode,
        leagueName
      );
    }
    return isFavoriteLeagueMatch(fav, leagueCode, leagueName);
  });
}

export function toggleFavoriteLeague(input: {
  code?: string;
  name?: string;
  country?: string;
}): { favorites: FavoriteLeagueEntry[]; added: boolean; entry: FavoriteLeagueEntry } {
  const parsed = parseLeagueCountryAndName(input.name || input.code, input.country, input.code);
  const fullName = formatFavoriteLeagueDisplayName({
    name: parsed.name,
    country: parsed.country,
  });
  const rawCode = String(input.code || '').trim();
  const cleanRawCode = cleanStr(rawCode);
  const safeCode =
    cleanRawCode && !SENTINEL_CODES.has(cleanRawCode)
      ? rawCode
      : cleanStr(fullName) || parsed.name;

  const candidate: FavoriteLeagueEntry = {
    code: safeCode,
    name: parsed.name || safeCode,
    country: parsed.country,
    addedAt: Date.now(),
  };

  const current = getFavoriteLeagues();
  const existingIdx = current.findIndex((fav) =>
    isFavoriteLeagueMatch(fav, candidate.code, candidate.name, candidate.country)
  );

  if (existingIdx >= 0) {
    const next = current.filter((_, idx) => idx !== existingIdx);
    setFavoriteLeagues(next, true);
    return { favorites: next, added: false, entry: candidate };
  }

  const next = [candidate, ...current];
  setFavoriteLeagues(next, true);
  return { favorites: next, added: true, entry: candidate };
}

export function buildFavoriteFilterTokens(favorites?: FavoriteLeagueEntry[]): string[] {
  const list = favorites ?? getFavoriteLeagues();
  return list
    .map((f) => {
      const code = (f.code || '').trim();
      const full = formatFavoriteLeagueDisplayName(f);
      return code && !SENTINEL_CODES.has(cleanStr(code)) ? code : full;
    })
    .filter(Boolean);
}

export function subscribeFavoriteLeagues(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handleCustom = () => listener();
  const handleStorage = (e: StorageEvent) => {
    if (e.key === FAVORITE_LEAGUES_STORAGE_KEY) {
      inMemoryFavorites = readFromStorage();
      listener();
    }
  };
  window.addEventListener(FAVORITE_LEAGUES_EVENT, handleCustom);
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener(FAVORITE_LEAGUES_EVENT, handleCustom);
    window.removeEventListener('storage', handleStorage);
  };
}

export function useFavoriteLeagues(): FavoriteLeagueEntry[] {
  const [favorites, setFavorites] = useState<FavoriteLeagueEntry[]>(() => getFavoriteLeagues());

  useEffect(() => {
    setFavorites(getFavoriteLeagues());
    return subscribeFavoriteLeagues(() => {
      setFavorites(getFavoriteLeagues());
    });
  }, []);

  return favorites;
}
