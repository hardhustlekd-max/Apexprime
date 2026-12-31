// Canonical mapping between legacy codes, popular codes, and native Flashscore slugs
const MAPPING: Record<string, string> = {
  'E0': 'england_premier_league',
  'ENG-PL': 'england_premier_league',
  'E1': 'england_championship',
  'SP1': 'spain_la_liga',
  'ESP-LL': 'spain_la_liga',
  'D1': 'germany_bundesliga',
  'GER-BL': 'germany_bundesliga',
  'D2': 'germany_2_bundesliga',
  'D3': 'germany_3_liga',
  'I1': 'italy_serie_a',
  'ITA-SA': 'italy_serie_a',
  'F1': 'france_ligue_1',
  'FRA-L1': 'france_ligue_1',
  'N1': 'netherlands_eredivisie',
  'P1': 'portugal_primeira_liga',

  'UCL': 'europe_champions_league_league_phase',
  'UCOL': 'europe_conference_league_league_phase',
  'EUR-CL': 'europe_champions_league_league_phase',
  'UEL': 'europe_europa_league_league_phase',
  'EUR-EL': 'europe_europa_league_league_phase',
  'UECL': 'europe_uefa_conference_league',
  'EUR-ECL': 'europe_uefa_conference_league',
  'BE1': 'belgium_jupiler_pro_league',
  'BEL2': 'belgium_challenger_pro_league',
  'ALG1': 'algeria_ligue_1',
  'ARG1': 'argentina_liga_profesional_clausura',
  'AUS1': 'australia_a_league',
  'SE1': 'sweden_allsvenskan',
  'A1': 'austria_bundesliga',
  'TUR1': 'turkey_super_lig',
  'SCO1': 'scotland_premiership',
};

// Synonym groups representing the same competition
const ALIAS_GROUPS: string[][] = [
  [
    'UCL',
    'EUR-CL',
    'EUROPE_CHAMPIONS_LEAGUE_LEAGUE_PHASE',
    'EUROPE_UEFA_CHAMPIONS_LEAGUE',
    'EUROPE_CHAMPIONS_LEAGUE',
    'CHAMPIONS_LEAGUE',
    'CHAMPIONS LEAGUE',
  ],
  [
    'UEL',
    'EUR-EL',
    'EUROPE_EUROPA_LEAGUE_LEAGUE_PHASE',
    'EUROPE_UEFA_EUROPA_LEAGUE',
    'EUROPE_EUROPA_LEAGUE',
    'EUROPA_LEAGUE',
    'EUROPA LEAGUE',
  ],
  [
    'UECL',
    'UCOL',
    'EUR-ECL',
    'EUROPE_UEFA_CONFERENCE_LEAGUE',
    'EUROPE_CONFERENCE_LEAGUE',
    'CONFERENCE_LEAGUE',
    'CONFERENCE LEAGUE',
  ],
  [
    'E0',
    'ENG-PL',
    'ENGLAND_PREMIER_LEAGUE',
    'PREMIER_LEAGUE',
    'PREMIER LEAGUE',
    'ENGLISH PREMIER LEAGUE',
  ],
  [
    'E1',
    'ENGLAND_CHAMPIONSHIP',
    'ENGLAND_EFL_CHAMPIONSHIP',
    'CHAMPIONSHIP',
    'EFL CHAMPIONSHIP',
    'ENGLISH CHAMPIONSHIP',
  ],
  [
    'SP1',
    'ESP-LL',
    'SPAIN_LA_LIGA',
    'SPAIN_LALIGA',
    'LA_LIGA',
    'LA LIGA',
    'LALIGA',
  ],
  [
    'SPAIN_LA_LIGA_2',
    'SPAIN_LALIGA2',
    'SPAIN_LALIGA_2',
    'SPAIN_SEGUNDA_DIVISION',
    'LALIGA2',
    'SEGUNDA DIVISION',
  ],
  [
    'D1',
    'GER-BL',
    'GERMANY_BUNDESLIGA',
    'BUNDESLIGA',
    'BUNDESLIGA_GERMANY',
    'GERMAN BUNDESLIGA',
  ],
  [
    'D2',
    'GERMANY_2_BUNDESLIGA',
    '2_BUNDESLIGA',
    '2. BUNDESLIGA',
  ],
  [
    'I1',
    'ITA-SA',
    'ITALY_SERIE_A',
    'SERIE_A',
    'SERIE A',
    'ITALIAN SERIE A',
  ],
  [
    'F1',
    'FRA-L1',
    'FRANCE_LIGUE_1',
    'LIGUE_1',
    'LIGUE 1',
    'FRENCH LIGUE 1',
  ],
  [
    'N1',
    'NL1',
    'NETHERLANDS_EREDIVISIE',
    'EREDIVISIE',
    'DUTCH EREDIVISIE',
  ],
  [
    'P1',
    'PO1',
    'PORTUGAL_PRIMEIRA_LIGA',
    'PORTUGAL_LIGA_PORTUGAL',
    'PRIMEIRA_LIGA',
    'PRIMEIRA LIGA',
    'LIGA PORTUGAL',
  ],
  [
    'PORTUGAL_LIGA_PORTUGAL_2',
    'PORTUGAL_SEGUNDA_LIGA',
    'LIGA PORTUGAL 2',
    'SEGUNDA LIGA',
  ],
  [
    'BE1',
    'BELGIUM_JUPILER_PRO_LEAGUE',
    'BELGIUM_JUPILER_LEAGUE',
    'BELGIAN_PRO_LEAGUE',
    'BELGIAN PRO LEAGUE',
    'JUPILER PRO LEAGUE',
    'JUPILER LEAGUE',
  ],
  [
    'TUR1',
    'TURKEY_SUPER_LIG',
    'TURKEY_SUPERLIGA',
    'SUPER LIG',
    'SUPERLIGA',
  ],
  [
    'SCO1',
    'SCOTLAND_PREMIERSHIP',
    'SCOTLAND_PREMIER_LEAGUE',
  ],
  [
    'GREECE_SUPER_LEAGUE',
    'GREECE_SUPERLEAGUE',
  ],
  [
    'SWITZERLAND_SUPER_LEAGUE',
    'SWITZERLAND_CHAMPIONSHIP',
  ],
  [
    'JAPAN_J1_LEAGUE',
    'JAPAN_J_LEAGUE',
  ],
  [
    'AUS1',
    'AUSTRALIA_A_LEAGUE',
    'AUSTRALIA_A_LEAGUE_MEN',
  ],
  [
    'ARG1',
    'ARGENTINA_LIGA_PROFESIONAL',
    'ARGENTINA_LIGA_PROFESIONAL_CLAUSURA',
    'ARGENTINA_TORNEO_BETANO',
  ],
  [
    'SAUDI_ARABIA_SAUDI_PROFESSIONAL_LEAGUE',
    'SAUDI_ARABIA_ROSHN_SAUDI_LEAGUE',
  ],
  [
    'NORTHERN_IRELAND_IFA_PREMIERSHIP',
    'NORTHERN_IRELAND_NIFL_PREMIERSHIP',
  ],
  [
    'OMAN_SULTAN_CUP',
    'OMAN_SULTAN_QABOOS_CUP',
    'SULTAN_QABOOS_CUP',
    'INTERNATIONAL_SULTAN_QABOOS_CUP',
  ],
  [
    'ASIA_SUPER_CUP_UAE_QATAR',
    'QATAR_UAE_SUPER_CUP',
    'INTERNATIONAL_QATAR_UAE_SUPER_CUP',
  ],
  [
    'THAILAND_THAI_FA_CUP',
    'THAILAND_FA_CUP',
  ],
  [
    'VIETNAM_V_LEAGUE_1',
    'VIETNAM_V_LEAGUE',
  ],
  [
    'SOUTH_AFRICA_MOTSEPE_FOUNDATION_CHAMPIONSHIP',
    'SOUTH_AFRICA_1ST_DIVISION',
  ],
  [
    'EGYPT_SECOND_DIVISION',
    'EGYPT_DIVISION_2_A',
  ],
  [
    'SPAIN_COPA_DEL_REY',
    'SPAIN_SPAIN_COPA_DEL_REY',
  ],
  [
    'GERMANY_DFB_POKAL',
    'INTERNATIONAL_GERMANY_DFB_POKAL',
  ],
  [
    'WORLD_FRIENDLY_INTERNATIONAL',
    'FRIENDLIES_NATIONAL_TEAMS',
    'INTERNATIONAL_FRIENDLIES_NATIONAL_TEAMS',
  ],
  [
    'WORLD_FRIENDLY_CLUB_TOURNAMENT',
    'CLUB_FRIENDLIES',
    'INTERNATIONAL_CLUB_FRIENDLIES',
  ],
  [
    'ENGLAND_EFL_CUP',
    'ENGLAND_LEAGUE_CUP',
    'ENGLAND_CARABAO_CUP',
    'EFL_CUP',
    'LEAGUE_CUP',
    'CARABAO_CUP',
  ],
  [
    'SERBIA_PRVA_LIGA',
    'SERBIA_MOZZART_BET_PRVA_LIGA',
    'SERBIA_1ST_LEAGUE',
    'SERBIA_FIRST_LEAGUE',
  ],
];

// Reverse map
const REVERSE_MAPPING: Record<string, string> = Object.fromEntries(
  Object.entries(MAPPING).map(([k, v]) => [v, k])
);

const CLEAN_STR_CACHE = new Map<string, string>();

export function cleanStr(val: string): string {
  const cached = CLEAN_STR_CACHE.get(val);
  if (cached !== undefined) return cached;
  const cleaned = val
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (CLEAN_STR_CACHE.size > 20000) {
    CLEAN_STR_CACHE.clear();
  }
  CLEAN_STR_CACHE.set(val, cleaned);
  return cleaned;
}

export function getSlugForCode(code: string): string {
  const norm = cleanStr(code);
  const up = code.toUpperCase().trim();
  return MAPPING[up] || norm;
}

export function getCodeForSlug(slug: string): string {
  const norm = cleanStr(slug);
  return REVERSE_MAPPING[norm] || slug.toUpperCase();
}

import { getCanonicalLeague, getCanonicalLeagues } from './canonicalLeagues.js';
import type { CanonicalLeague } from './canonicalLeagues.js';
import { isSimulationLeague } from './simulationLeagues.js';

export { isSimulationLeague };

export interface RegisteredMelbetLeague {
  champId: number;
  code: string;
  name: string;
  rawTitle: string;
  country: string;
  aliases: string[];
}

const KNOWN_TITLE_COUNTRIES: Array<{ pattern: RegExp; country: string }> = [
  { pattern: /^england\b|^english\b/i, country: 'England' },
  { pattern: /^spain\b|^spanish\b/i, country: 'Spain' },
  { pattern: /^germany\b|^german\b/i, country: 'Germany' },
  { pattern: /^italy\b|^italian\b/i, country: 'Italy' },
  { pattern: /^france\b|^french\b|\bcoupe de france\b/i, country: 'France' },
  { pattern: /^portugal\b|^portuguese\b/i, country: 'Portugal' },
  { pattern: /^netherlands\b|^dutch\b/i, country: 'Netherlands' },
  { pattern: /^belgium\b|^belgian\b/i, country: 'Belgium' },
  { pattern: /^scotland\b|^scottish\b/i, country: 'Scotland' },
  { pattern: /^turkey\b|^turkish\b/i, country: 'Turkey' },
  { pattern: /^austria\b|^austrian\b/i, country: 'Austria' },
  { pattern: /^poland\b|^polish\b/i, country: 'Poland' },
  { pattern: /^denmark\b|^danish\b/i, country: 'Denmark' },
  { pattern: /^norway\b|^norwegian\b/i, country: 'Norway' },
  { pattern: /^sweden\b|^swedish\b/i, country: 'Sweden' },
  { pattern: /^czech\b/i, country: 'Czech Republic' },
  { pattern: /^greek\b|^greece\b/i, country: 'Greece' },
  { pattern: /^russian\b|^russia\b/i, country: 'Russia' },
  { pattern: /\bcopa colombia\b/i, country: 'Colombia' },
  { pattern: /^bahrain\b/i, country: 'Bahrain' },
  { pattern: /^sultan qaboos cup\b/i, country: 'Oman' },
  { pattern: /^qatar\s*-\s*uae\b/i, country: 'Asia' },
  { pattern: /^uefa\b/i, country: 'Europe' },
  { pattern: /^afc\b|^asean\b/i, country: 'Asia' },
  { pattern: /^caf\b|^africa\b/i, country: 'Africa' },
  { pattern: /^copa libertadores\b|^copa sudamericana\b/i, country: 'South America' },
  { pattern: /^friendlies\b|^club friendlies\b/i, country: 'World' },
  { pattern: /^ukraine\b/i, country: 'Ukraine' },
  { pattern: /^thailand\b/i, country: 'Thailand' },
  { pattern: /^switzerland\b/i, country: 'Switzerland' },
  { pattern: /^burkina faso\b/i, country: 'Burkina Faso' },
  { pattern: /^angola\b/i, country: 'Angola' },
  { pattern: /^botswana\b/i, country: 'Botswana' },
  { pattern: /^gibraltar\b/i, country: 'Gibraltar' },
  { pattern: /^seychelles\b/i, country: 'Seychelles' },
  { pattern: /^niger\b/i, country: 'Niger' },
  { pattern: /^nicaragua\b/i, country: 'Nicaragua' },
  { pattern: /^zambia\b/i, country: 'Zambia' },
];

export function extractCountryAndTitle(
  rawTitle: string,
  explicitCountry?: string
): { country: string; tournament: string } {
  let title = String(rawTitle || '').trim();
  let country = String(explicitCountry || '').trim();

  if (!country) {
    const colonOrDot = title.match(/^([A-Za-zÀ-ÿ&.\-\s]{2,34}?)[.:]\s+(.+)$/);
    if (colonOrDot) {
      const candCountry = colonOrDot[1].trim();
      const candTitle = colonOrDot[2].trim();
      if (
        candTitle.length > 0 &&
        !/^\d+$/.test(candCountry) &&
        !/^(?:friendlies(?:\s+u\d+)?|friendly|fc|afc|caf|uefa|concacaf|asean|copa|coppa|coupe|liga|super|cup|u\d{2})$/i.test(
          candCountry
        )
      ) {
        country = candCountry;
        title = candTitle;
      }
    }
  }

  if (!country) {
    for (const rule of KNOWN_TITLE_COUNTRIES) {
      if (rule.pattern.test(title)) {
        country = rule.country;
        break;
      }
    }
  }

  if (country && country.toLowerCase() !== 'international') {
    const esc = country.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Strip leading "<Country>. ", "<Country>: ", or redundant "<Country> " prefix (e.g. "Germany DFB Pokal")
    const stripped = title
      .replace(new RegExp(`^${esc}\\s*[.:]\\s*`, 'i'), '')
      .replace(new RegExp(`^${esc}\\s+(?=(?:super\\s+cup|cup|pokal|dfb|fa|efl|league|liga|serie|ligue|primera|segunda|bundesliga|premier|championship|division)\\b)`, 'i'), '')
      .trim();
    if (stripped) {
      title = stripped;
    }
  }

  return { country: country || 'International', tournament: title };
}

export function compactLeagueName(raw?: string): string {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(primera|segunda|tercera)\s+division\s+(rfef)\b/gi, '$1 $2')
    .replace(/\bsuper\s*league\b|\bsuperliga\b/gi, 'superleague')
    .replace(/\bla\s*liga\b/gi, 'laliga')
    .replace(/\bprimeira\s+liga\b|\bliga\s+portugal\b/gi, 'primeiraliga')
    .replace(/[^a-z0-9]+/g, '');
}

// Canonical name indexes (cold-start lookups; codes go through getCanonicalLeague).
// A name can map to several entries (e.g. stripped "Premier League"); callers
// must handle ambiguity instead of assuming a single hit.
const CANON_BY_CLEAN_NAME = new Map<string, CanonicalLeague[]>();
const CANON_BY_CLEAN_STRIPPED_NAME = new Map<string, CanonicalLeague[]>();

/** Display name without a leading "Country: " prefix, e.g. "England: Championship" -> "Championship". */
function canonicalDisplayName(l: CanonicalLeague): string {
  const idx = l.name.indexOf(': ');
  return idx > 0 ? l.name.slice(idx + 2).trim() : l.name;
}

for (const l of getCanonicalLeagues()) {
  const full = cleanStr(l.name);
  if (full) {
    const arr = CANON_BY_CLEAN_NAME.get(full) || [];
    arr.push(l);
    CANON_BY_CLEAN_NAME.set(full, arr);
  }
  const stripped = cleanStr(canonicalDisplayName(l));
  if (stripped && stripped !== full) {
    const arr = CANON_BY_CLEAN_STRIPPED_NAME.get(stripped) || [];
    arr.push(l);
    CANON_BY_CLEAN_STRIPPED_NAME.set(stripped, arr);
  }
}

/** Canonical entries whose full or stripped display name matches query (exact, cleaned). */
function findCanonicalByName(query: string): CanonicalLeague[] {
  const cleaned = cleanStr(query);
  if (!cleaned) return [];
  return CANON_BY_CLEAN_NAME.get(cleaned) || CANON_BY_CLEAN_STRIPPED_NAME.get(cleaned) || [];
}

// Dynamic Melbet canonical league registry (primary source of truth once populated)
let REGISTERED_MELBET_LEAGUES: RegisteredMelbetLeague[] = [];
const MELBET_BY_CODE = new Map<string, RegisteredMelbetLeague>();
const MELBET_BY_ALIAS = new Map<string, RegisteredMelbetLeague>();
const MELBET_BY_COUNTRY_TITLE = new Map<string, RegisteredMelbetLeague>();
const MELBET_BY_GLOBAL_TITLE = new Map<string, RegisteredMelbetLeague>();

let leagueMapperEpoch = 1;

export function registerMelbetLeagues(leagues: RegisteredMelbetLeague[]): void {
  REGISTERED_MELBET_LEAGUES = Array.isArray(leagues) ? leagues.slice() : [];
  MELBET_BY_CODE.clear();
  MELBET_BY_ALIAS.clear();
  MELBET_BY_COUNTRY_TITLE.clear();
  MELBET_BY_GLOBAL_TITLE.clear();
  CLEAN_ALIASES_CACHE.clear();
  MATCHES_LEAGUE_CACHE.clear();
  leagueMapperEpoch++;

  for (const item of REGISTERED_MELBET_LEAGUES) {
    const codeKey = cleanStr(item.code || '');
    if (codeKey) {
      MELBET_BY_CODE.set(codeKey, item);
      if (!MELBET_BY_ALIAS.has(codeKey)) MELBET_BY_ALIAS.set(codeKey, item);
    }
    const rawKey = cleanStr(item.rawTitle || '');
    if (rawKey && !MELBET_BY_ALIAS.has(rawKey)) {
      MELBET_BY_ALIAS.set(rawKey, item);
    }
    for (const a of item.aliases || []) {
      const ca = cleanStr(a);
      if (ca && !MELBET_BY_ALIAS.has(ca)) {
        MELBET_BY_ALIAS.set(ca, item);
      }
    }
    const parsed = extractCountryAndTitle(item.rawTitle || item.name, item.country);
    const compactTitle = compactLeagueName(parsed.tournament);
    const compactCountry = cleanStr(parsed.country);
    if (compactTitle) {
      if (!compactCountry || compactCountry === 'international' || compactCountry === 'world' || compactCountry === 'europe') {
        if (!MELBET_BY_GLOBAL_TITLE.has(compactTitle)) {
          MELBET_BY_GLOBAL_TITLE.set(compactTitle, item);
        }
      } else {
        const pairKey = `${compactCountry}::${compactTitle}`;
        if (!MELBET_BY_COUNTRY_TITLE.has(pairKey)) {
          MELBET_BY_COUNTRY_TITLE.set(pairKey, item);
        }
      }
    }
  }
}

export function getRegisteredMelbetLeagues(): RegisteredMelbetLeague[] {
  return REGISTERED_MELBET_LEAGUES;
}

export function findRegisteredMelbetLeague(
  codeOrName?: string | null,
  country?: string | null
): RegisteredMelbetLeague | undefined {
  if (REGISTERED_MELBET_LEAGUES.length === 0 || !codeOrName) return undefined;
  const raw = String(codeOrName).trim();
  if (!raw) return undefined;

  const cleaned = cleanStr(raw);
  const directCode = MELBET_BY_CODE.get(cleaned);
  if (directCode) return directCode;

  const parsed = extractCountryAndTitle(raw, country || undefined);
  const compactTitle = compactLeagueName(parsed.tournament);
  const compactCountry = cleanStr(parsed.country);
  if (compactTitle) {
    if (compactCountry && compactCountry !== 'international' && compactCountry !== 'world') {
      const hit = MELBET_BY_COUNTRY_TITLE.get(`${compactCountry}::${compactTitle}`);
      if (hit) return hit;
    }
    const globalHit = MELBET_BY_GLOBAL_TITLE.get(compactTitle);
    if (globalHit) return globalHit;
  }

  const byAlias = MELBET_BY_ALIAS.get(cleaned);
  if (byAlias) return byAlias;

  if (country) {
    const withCountry = cleanStr(`${country}_${parsed.tournament || raw}`);
    if (withCountry) {
      const hit = MELBET_BY_ALIAS.get(withCountry);
      if (hit) return hit;
    }
  }

  return undefined;
}


/**
 * Returns all uppercase string aliases and permutations for a given league code or name
 */
export function getLeagueAliases(query: string): string[] {
  if (!query || query === 'ALL') return [];
  const cleanQ = cleanStr(query).toUpperCase();
  const rawUp = query.toUpperCase().trim();
  const found = new Set<string>([cleanQ, rawUp]);

  const mappedSlug = getSlugForCode(query).toUpperCase();
  if (mappedSlug) found.add(mappedSlug);

  const mappedCode = getCodeForSlug(query);
  if (mappedCode) found.add(mappedCode.toUpperCase());

  const melbetHit = MELBET_BY_CODE.get(cleanStr(query)) || MELBET_BY_ALIAS.get(cleanStr(query));
  if (melbetHit) {
    found.add(melbetHit.code.toUpperCase());
    found.add(cleanStr(melbetHit.code).toUpperCase());
    found.add(cleanStr(melbetHit.name).toUpperCase());
    if (melbetHit.rawTitle) found.add(cleanStr(melbetHit.rawTitle).toUpperCase());
    for (const a of melbetHit.aliases || []) {
      found.add(a.toUpperCase());
      found.add(cleanStr(a).toUpperCase());
    }
  }

  // Canonical list (fallback / legacy code aliases)
  const fromCode = getCanonicalLeague(rawUp);
  if (fromCode) {
    found.add(fromCode.code.toUpperCase());
    found.add(cleanStr(fromCode.name).toUpperCase());
    found.add(cleanStr(canonicalDisplayName(fromCode)).toUpperCase());
    if (fromCode.country) {
      found.add(cleanStr(`${fromCode.country}_${fromCode.name}`).toUpperCase());
      found.add(cleanStr(`${fromCode.country}_${canonicalDisplayName(fromCode)}`).toUpperCase());
    }
  }

  for (const fromName of findCanonicalByName(query)) {
    found.add(fromName.code.toUpperCase());
    found.add(cleanStr(fromName.name).toUpperCase());
    found.add(cleanStr(canonicalDisplayName(fromName)).toUpperCase());
    if (fromName.country) {
      found.add(cleanStr(`${fromName.country}_${fromName.name}`).toUpperCase());
      found.add(cleanStr(`${fromName.country}_${canonicalDisplayName(fromName)}`).toUpperCase());
    }
  }

  for (const group of ALIAS_GROUPS) {
    const matchesGroup = group.some((item) => {
      const it = cleanStr(item).toUpperCase();
      return it === cleanQ;
    });
    if (matchesGroup) {
      for (const g of group) {
        found.add(g.toUpperCase());
        found.add(cleanStr(g).toUpperCase());
      }
    }
  }

  return Array.from(found).filter(Boolean);
}

const CLEAN_ALIASES_CACHE = new Map<string, string[]>();

function getCleanLeagueAliases(query: string): string[] {
  const cached = CLEAN_ALIASES_CACHE.get(query);
  if (cached) return cached;
  const cleaned = getLeagueAliases(query).map((a) => cleanStr(a)).filter(Boolean);
  if (CLEAN_ALIASES_CACHE.size > 5000) {
    CLEAN_ALIASES_CACHE.clear();
  }
  CLEAN_ALIASES_CACHE.set(query, cleaned);
  return cleaned;
}

const MATCHES_LEAGUE_CACHE = new Map<string, boolean>();

/**
 * Tests whether a fixture/match belongs to the requested league query
 */
export function matchesLeague(
  itemLeague: string | undefined,
  itemLeagueName: string | undefined,
  targetQuery: string | undefined
): boolean {
  if (!targetQuery || targetQuery === 'ALL') return true;

  const pairKey = `${itemLeague || ''}\u0000${itemLeagueName || ''}\u0000${targetQuery}`;
  const cached = MATCHES_LEAGUE_CACHE.get(pairKey);
  if (cached !== undefined) return cached;

  const cleanTarget = cleanStr(targetQuery);
  const cleanItem = itemLeague ? cleanStr(itemLeague) : '';
  const cleanName = itemLeagueName ? cleanStr(itemLeagueName) : '';

  let result = false;
  if ((cleanItem && cleanItem === cleanTarget) || (cleanName && cleanName === cleanTarget)) {
    result = true;
  } else {
    const aliases = getCleanLeagueAliases(targetQuery);
    for (let i = 0; i < aliases.length; i++) {
      const alias = aliases[i];
      if (cleanItem && cleanItem === alias) {
        result = true;
        break;
      }
      if (cleanName && cleanName === alias) {
        result = true;
        break;
      }
      if (alias.length >= 3 && cleanItem && (cleanItem.includes(alias) || alias.includes(cleanItem))) {
        result = true;
        break;
      }
      if (alias.length >= 3 && cleanName && (cleanName.includes(alias) || alias.includes(cleanName))) {
        result = true;
        break;
      }
    }

    if (!result) {
      // Check if target matches a canonical league reference
      const refs = getCanonicalLeague(targetQuery.trim())
        ? [getCanonicalLeague(targetQuery.trim()) as CanonicalLeague]
        : findCanonicalByName(targetQuery);
      for (const ref of refs) {
        const refName = cleanStr(ref.name);
        const refDisplay = cleanStr(canonicalDisplayName(ref));
        const refCountryName = ref.country ? cleanStr(`${ref.country}_${ref.name}`) : '';
        const refCountryDisplay = ref.country ? cleanStr(`${ref.country}_${canonicalDisplayName(ref)}`) : '';
        if (
          (refCountryName && ((cleanItem && cleanItem === refCountryName) || (cleanName && cleanName === refCountryName))) ||
          (refCountryDisplay && ((cleanItem && cleanItem === refCountryDisplay) || (cleanName && cleanName === refCountryDisplay))) ||
          (refName && ((cleanItem && cleanItem === refName) || (cleanName && cleanName === refName))) ||
          (refDisplay && ((cleanItem && cleanItem === refDisplay) || (cleanName && cleanName === refDisplay)))
        ) {
          result = true;
          break;
        }
      }
    }
  }

  if (MATCHES_LEAGUE_CACHE.size > 8000) {
    MATCHES_LEAGUE_CACHE.clear();
  }
  MATCHES_LEAGUE_CACHE.set(pairKey, result);
  return result;
}

/**
 * Detects synthetic, placeholder, or fake betting specials (e.g. "Home vs Away", "Special bets", statistics props)
 */
export function isSpecialOrFakeMatch(homeTeam?: string, awayTeam?: string): boolean {
  if (!homeTeam || !awayTeam) return true;
  const h = homeTeam.trim().toLowerCase();
  const a = awayTeam.trim().toLowerCase();
  if (!h || !a || h === a) return true;

  const FAKE_PATTERNS = [
    /\b(?:special\s*bets?|specials?)\b/i,
    /\b(?:corners?|yellow\s*cards?|fouls?|shots?|offsides?|statistics|player\s*bets?)\b/i,
    /^(?:home|away|home\s*team|away\s*team)$/i,
    /\b(?:tbd|to\s*be\s*decided|winner\s+(?:qf|sf|match|group)|loser\s+(?:qf|sf|match))\b/i,
    /\b(?:fantasy|cyber|esport|electronic)\b/i
  ];

  if (FAKE_PATTERNS.some((p) => p.test(h) || p.test(a))) return true;
  if ((h === 'home' && a === 'away') || (h.startsWith('home ') && a.startsWith('away '))) return true;
  return false;
}

const MINOR_AMATEUR_LEAGUE_PATTERNS = [
  // Youth / Academy / Reserves
  /\b(?:u\s*1[4-9]|u\s*2[0-3]|under\s*1[4-9]|under\s*2[0-3]|youth|junior|academy|reserve(?:s|\s+league)?|primavera|next\s*gen|development\s+league|elite\s+league\s+u20)\b/i,
  // England lower non-league / U21 reserve
  /\b(?:premier\s+league\s+2|northern\s+premier|southern\s+league|isthmian|northern\s+league\s+div|essex\s+senior|hellenic\s+league|north\s+west\s+counties|western\s+league|combined\s+counties|midland\s+football\s+league|spartan\s+south\s+midlands|leinster\s+senior)\b/i,
  // Germany amateur (Oberliga / Verbandsliga / Landesliga / Bezirksliga)
  /\b(?:oberliga|verbandsliga|landesliga|bezirksliga)\b/i,
  // Netherlands amateur (Tweede / Derde / Vierde Divisie / Hoofdklasse)
  /\b(?:tweede\s+divisie|derde\s+divisie|vierde\s+divisie|hoofdklasse)\b/i,
  // Italy amateur (Serie D and below)
  /\b(?:serie\s+d|eccellenza|promozione)\b/i,
  // Spain amateur (Segunda/Tercera Federacion / RFEF / Preferente / Autonomica)
  /\b(?:(?:segunda|tercera)\s+(?:federaci[oó]n|rfef)|regional\s+preferente|divisi[oó]n\s+de\s+honor\s+juvenil)\b/i,
  // France amateur (National 2 & 3 / Regional)
  /\b(?:national\s+[23]|r[eé]gional\s+[123])\b/i,
  // Israel lower amateur
  /\b(?:liga\s+alef|liga\s+bet|liga\s+gimel)\b/i,
  // Algeria interregional / lower
  /\b(?:inter[- ]?r[eé]gions?|interregional)\b/i,
  // Egypt lower amateur
  /\b(?:second\s+division\s+b|third\s+division)\b/i,
  // Novelty / Street / Barrios / Small-sided
  /\b(?:kings?\s*(?:league|cup|world)|baller\s*league|icon\s*league|7v7|6v6|futsal|indoor|barrios?)\b/i
];

const MINOR_NON_DATA_COUNTRIES = new Set([
  'cuba', 'gambia', 'lesotho', 'mali', 'mauritania', 'myanmar', 'rwanda',
  'san marino', 'uganda', 'laos', 'cambodia', 'gibraltar', 'bermuda',
  'barbados', 'bhutan', 'maldives', 'somalia', 'south sudan', 'yemen',
  'djibouti', 'eswatini', 'burundi', 'chad', 'central african republic', 'eritrea'
]);

const MINOR_NON_DATA_COUNTRY_REGEX = new RegExp(
  `\\b(?:${Array.from(MINOR_NON_DATA_COUNTRIES)
    .map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|')})\\b`,
  'i'
);

/**
 * Checks whether a league belongs to an obscure, lower-tier amateur, or non-globally tracked competition.
 */
export function isUnsupportedMinorLeague(
  league?: string | null,
  leagueName?: string | null,
  country?: string | null,
  stage?: string | null
): boolean {
  const c = String(country || '').trim().toLowerCase();
  if (c && MINOR_NON_DATA_COUNTRIES.has(c)) {
    return true;
  }

  const combined = [league, leagueName, country, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!combined) return false;

  if (MINOR_NON_DATA_COUNTRY_REGEX.test(combined)) {
    return true;
  }

  return MINOR_AMATEUR_LEAGUE_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Checks whether a league/tournament belongs to an excluded competition (simulation/virtual/esports, amateur/youth, or fake matches).
 * Known volatile senior leagues are intentionally NOT hard-excluded here so ingestion and prediction workflows cover them
 * and rely on dynamic volatility (V_L), league track-record, and optional display filters instead.
 */
export function isExcludedLeague(
  league?: string,
  leagueName?: string,
  country?: string,
  leagueUrl?: string,
  stage?: string,
  homeTeam?: string,
  awayTeam?: string
): boolean {
  if (
    (homeTeam !== undefined || awayTeam !== undefined) &&
    isSpecialOrFakeMatch(homeTeam, awayTeam)
  ) {
    return true;
  }

  if (isSimulationLeague(league, leagueName, country, leagueUrl, stage, homeTeam, awayTeam)) {
    return true;
  }

  if (isUnsupportedMinorLeague(league, leagueName, country, stage)) {
    return true;
  }

  // Exclude explicit youth / U14-U23 / reserve fixtures even when competition string omits age suffix
  const youthTeamPattern = /\b(?:u\s*1[4-9]|u\s*2[0-3]|under\s*1[4-9]|under\s*2[0-3]|reserves?)\b/i;
  if ((homeTeam && youthTeamPattern.test(homeTeam)) || (awayTeam && youthTeamPattern.test(awayTeam))) {
    return true;
  }

  const codeLower = (league || '').trim().toLowerCase();
  const nameLower = (leagueName || '').trim().toLowerCase();
  const countryLower = (country || '').trim().toLowerCase();
  const urlLower = (leagueUrl || '').trim().toLowerCase();

  // Completely exclude Brazil, Liberia, Cameroon, and Iraq everywhere
  if (
    countryLower === 'brazil' ||
    countryLower === 'liberia' ||
    countryLower === 'cameroon' ||
    countryLower === 'iraq' ||
    /^(?:bra\d*(?:_|$)|brazil(?:_|$)|brasileir)/.test(codeLower) ||
    /^(?:lbr\d*(?:_|$)|liberia(?:_|$))/.test(codeLower) ||
    /^(?:cmr\d*(?:_|$)|cameroon(?:_|$))/.test(codeLower) ||
    /^(?:irq\d*(?:_|$)|iraq(?:_|$))/.test(codeLower) ||
    urlLower.includes('/football/brazil') ||
    urlLower.includes('/football/liberia') ||
    urlLower.includes('/football/cameroon') ||
    urlLower.includes('/football/iraq') ||
    /\bbrazil\b/.test(nameLower) ||
    nameLower.includes('brasileirao') ||
    nameLower.includes('campeonato brasileiro') ||
    /\bliberia\b/.test(nameLower) ||
    /\bcameroon\b/.test(nameLower) ||
    /\biraq\b/.test(nameLower)
  ) {
    return true;
  }

  return false;
}

/**
 * Hard-blocks only genuine non-matches (placeholder/prop specials, fake teams,
 * and simulated/virtual/cyber/esports competitions) while allowing all real
 * football competitions listed by Melbet to flow through ingestion, storage,
 * prediction, and display views.
 */
export function isHardExcludedMatch(
  league?: string,
  leagueName?: string,
  country?: string,
  leagueUrl?: string,
  stage?: string,
  homeTeam?: string,
  awayTeam?: string
): boolean {
  if (
    (homeTeam !== undefined || awayTeam !== undefined) &&
    isSpecialOrFakeMatch(homeTeam, awayTeam)
  ) {
    return true;
  }

  if (isSimulationLeague(league, leagueName, country, leagueUrl, stage, homeTeam, awayTeam)) {
    return true;
  }

  return false;
}

export type LeagueScoringTier =
  | 'SENIOR_11V11'
  | 'WOMEN_SENIOR'
  | 'YOUTH_ACADEMY'
  | 'NOVELTY_SMALL_SIDED';

const NOVELTY_SMALL_SIDED_PATTERN =
  /\b(?:kings?\s*(?:league|cup|world)|baller\s*league|icon\s*league|7v7|6v6|futsal|indoor|beach\s*soccer)\b/i;
const YOUTH_ACADEMY_PATTERN =
  /\b(?:u\s*-?\s*(?:1[0-9]|2[0-3])|under\s*-?\s*(?:1[0-9]|2[0-3])|youth|juvenil|junior|academy|reserve(?:s|\s+league)?|primavera|next\s*gen|development\s+league|elite\s+league\s+u\d+|premier\s+league\s+2|pl2)\b/i;
const WOMEN_SENIOR_PATTERN =
  /\b(?:women(?:'?s)?|woman|femenin[oa]|femenil|feminin[ae]?|frauen|vrouwen|damer|kvinner|donne|femminile|ladies|girls|nwsl|wsl|uwcl|sznl\s+women|liga\s*f|we\s+league)\b/i;

const CLASSIFY_TIER_CACHE = new Map<string, LeagueScoringTier>();

/**
 * Segregates high-variance novelty small-sided leagues, youth/reserve tiers,
 * and women's competitions from standard senior 11v11 men's baselines.
 */
export function classifyLeagueTier(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null
): LeagueScoringTier {
  const key = `${league || ''}\u0000${leagueName || ''}\u0000${stage || ''}`;
  const cached = CLASSIFY_TIER_CACHE.get(key);
  if (cached !== undefined) return cached;

  const text = [league, leagueName, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let tier: LeagueScoringTier = 'SENIOR_11V11';
  if (text) {
    if (NOVELTY_SMALL_SIDED_PATTERN.test(text)) tier = 'NOVELTY_SMALL_SIDED';
    else if (YOUTH_ACADEMY_PATTERN.test(text)) tier = 'YOUTH_ACADEMY';
    else if (WOMEN_SENIOR_PATTERN.test(text) || /\(\s*[wf]\s*\)/i.test(text) || /\s[wf]$/i.test(text)) tier = 'WOMEN_SENIOR';
  }

  if (CLASSIFY_TIER_CACHE.size > 4000) {
    CLASSIFY_TIER_CACHE.clear();
  }
  CLASSIFY_TIER_CACHE.set(key, tier);
  return tier;
}

const FRIENDLY_COMP_PATTERN = /\b(?:friendly|friendlies|club\s+friendly)\b/i;

/**
 * Third-division / 4th-tier amateur leagues: 3rd divisions, "3. Liga",
 * Italy Serie D. These almost never have an archive or standings, so they
 * dominate the below-70% tail in the completeness report.
 */
const LOW_DIVISION_PATTERN =
  /\b(?:division\s*3|3rd\s+division|third\s+division|div\s*3|liga\s*3|3\s*\.?\s*liga|serie\s*d)\b/i;

/**
 * Fix 5 (coverage 745/1495) — leagues that are not predictable in practice:
 * friendlies, youth/reserve competitions (U19/U20 and below), and 3rd
 * divisions / Serie D. They stay listed in the fixtures list; they are
 * only excluded from the *prediction denominator* (the upcoming-match
 * count and the completeness report's totalUpcoming), so the coverage
 * ratio measures matches that could ever be predicted. This is a counting
 * change only — it never gates ingestion, scraping, or display.
 */
export function isUnpredictableLeague(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null
): boolean {
  // Canonical flag first when the league is known (by code, then by name).
  // Name matches only count when every candidate agrees; ambiguous names
  // fall through to the regex patterns below.
  const byCode = getCanonicalLeague(league) || getCanonicalLeague(leagueName);
  if (byCode) return byCode.unpredictable;
  const byName = findCanonicalByName(league || '').concat(findCanonicalByName(leagueName || ''));
  if (byName.length > 0) {
    const flags = new Set(byName.map((l) => l.unpredictable));
    if (flags.size === 1) return byName[0].unpredictable;
  }
  const text = [league, leagueName, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return false;
  if (FRIENDLY_COMP_PATTERN.test(text)) return true;
  if (YOUTH_ACADEMY_PATTERN.test(text)) return true;
  if (LOW_DIVISION_PATTERN.test(text)) return true;
  return false;
}
const NEUTRAL_OR_CUP_COMP_PATTERN =
  /\b(?:nations\s+league|qualification|qualifiers|world\s+cup|euro\s+u|afcon|africa\s+cup|asian\s+cup|concacaf|copa\s+america|play\s*offs?|play-?in|preliminary|trophy|fa\s+cup|copa|pokal|coupe|coppa)\b/i;
const COMP_HA_SCALE_CACHE = new Map<string, number>();

/**
 * Returns empirical home-advantage dampening scale by competition format.
 * Standard domestic home/away leagues = 1.00; cups & qualifiers = 0.72; friendlies = 0.50.
 */
export function getCompetitionHomeAdvantageScale(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null
): number {
  const key = `${league || ''}\u0000${leagueName || ''}\u0000${stage || ''}`;
  const cached = COMP_HA_SCALE_CACHE.get(key);
  if (cached !== undefined) return cached;

  const text = [league, leagueName, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let scale = 1.0;
  if (text) {
    if (FRIENDLY_COMP_PATTERN.test(text)) scale = 0.50;
    else if (NEUTRAL_OR_CUP_COMP_PATTERN.test(text)) scale = 0.72;
  }

  if (COMP_HA_SCALE_CACHE.size > 4000) {
    COMP_HA_SCALE_CACHE.clear();
  }
  COMP_HA_SCALE_CACHE.set(key, scale);
  return scale;
}

/**
 * Maps a raw competition/tournament + country name (Flashscore or Melbet) to canonical LeagueCode & display name.
 * Uses the registered Melbet league list as the primary canonical mapping once loaded.
 */
export function mapTournamentToLeagueCode(
  tournament: string,
  country: string
): { code: string; name: string } {
  const preCleaned = String(tournament || '').replace(/^[A-Z\s]+:\s*/, '').trim();
  const parsed = extractCountryAndTitle(preCleaned, country);
  const cleanedTournament = parsed.tournament;
  const trimmedCountry = parsed.country === 'International' ? '' : parsed.country;

  // 0. Primary canonical lookup: registered Melbet league list
  if (REGISTERED_MELBET_LEAGUES.length > 0) {
    const compactTitle = compactLeagueName(cleanedTournament);
    const compactCountry = cleanStr(trimmedCountry);
    if (compactTitle) {
      if (compactCountry && compactCountry !== 'world') {
        const pairHit = MELBET_BY_COUNTRY_TITLE.get(`${compactCountry}::${compactTitle}`);
        if (pairHit) {
          return { code: pairHit.code, name: pairHit.name };
        }
      }
      const globalHit = MELBET_BY_GLOBAL_TITLE.get(compactTitle);
      if (globalHit) {
        return { code: globalHit.code, name: globalHit.name };
      }
    }
    if (trimmedCountry) {
      const aliasHit = MELBET_BY_ALIAS.get(cleanStr(`${trimmedCountry}_${cleanedTournament}`));
      if (aliasHit) {
        return { code: aliasHit.code, name: aliasHit.name };
      }
    }
  }

  const cleanedLower = cleanedTournament.toLowerCase();
  const cleanedCompact = cleanedLower.replace(/\s+/g, '');
  const countryLower = trimmedCountry.toLowerCase();

  const matchesCountry = (l: CanonicalLeague) =>
    l.country?.toLowerCase() === countryLower ||
    countryLower === 'international' ||
    (countryLower === '' && l.country?.toLowerCase() === 'europe');

  // Canonical display name: full ("England: Championship") and stripped ("Championship").
  const canonNames = (l: CanonicalLeague): string[] => {
    const full = l.name.toLowerCase();
    const stripped = canonicalDisplayName(l).toLowerCase();
    return stripped === full ? [full] : [full, stripped];
  };

  // 1. Exact / space-normalized league name match (fallback / canonical short codes like E0, SP1, D1, I1, F1, UCL)
  const exactMatch = getCanonicalLeagues().find((l) => {
    if (!matchesCountry(l)) return false;
    return canonNames(l).some(
      (ln) => ln === cleanedLower || ln.replace(/\s+/g, '') === cleanedCompact
    );
  });
  if (exactMatch) {
    return { code: exactMatch.code, name: exactMatch.name };
  }

  // 2. Fallback to substring match in the canonical list
  if (cleanedLower.length > 0) {
    const subMatch = getCanonicalLeagues().find(
      (l) => matchesCountry(l) && canonNames(l).some((ln) => ln.includes(cleanedLower))
    );
    if (subMatch) {
      return { code: subMatch.code, name: subMatch.name };
    }
  }

  const countryPrefix = trimmedCountry || 'International';
  const nativeCode = `${countryPrefix}_${cleanedTournament}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  const name = trimmedCountry ? `${trimmedCountry}: ${cleanedTournament}` : cleanedTournament;
  return { code: nativeCode || 'all', name: name || 'Football' };
}

/**
 * Resolves a raw division code, Flashscore slug, or competition string into a clean human-readable competition name.
 */
export function resolveDisplayCompetitionName(
  codeOrDiv?: string | null,
  leagueName?: string | null
): string {
  const rawName = String(leagueName || '').trim();
  const rawCode = String(codeOrDiv || '').trim();

  const isGeneric = (v: string) => {
    const low = v.toLowerCase();
    return !v || low === 'flashscore' || low === 'melbet' || low === 'league' || low === 'all' || low === 'unknown';
  };

  if (!isGeneric(rawCode)) {
    const melbetByCode = MELBET_BY_CODE.get(cleanStr(rawCode));
    if (melbetByCode) return melbetByCode.name;
  }

  if (!isGeneric(rawName)) {
    const melbetByName = MELBET_BY_CODE.get(cleanStr(rawName));
    if (melbetByName) return melbetByName.name;
    const dsByNameCode = getCanonicalLeague(rawName.toUpperCase());
    if (dsByNameCode) return dsByNameCode.name;
    // If rawName looks like a snake_case slug (e.g. "england_premier_league"), convert nicely
    if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(rawName)) {
      const mapped = REVERSE_MAPPING[rawName.toLowerCase()];
      if (mapped && getCanonicalLeague(mapped)) {
        return getCanonicalLeague(mapped)!.name;
      }
      return rawName
        .split('_')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
    return rawName;
  }

  if (!isGeneric(rawCode)) {
    const melbetAlias = MELBET_BY_ALIAS.get(cleanStr(rawCode));
    if (melbetAlias) return melbetAlias.name;

    const up = rawCode.toUpperCase();
    const ds = getCanonicalLeague(up);
    if (ds) return ds.name;

    const slug = MAPPING[up] || cleanStr(rawCode);
    const revCode = REVERSE_MAPPING[slug];
    if (revCode && getCanonicalLeague(revCode)) {
      return getCanonicalLeague(revCode)!.name;
    }

    if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(rawCode)) {
      return rawCode
        .split('_')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
    return rawCode;
  }

  return 'League';
}

interface LeagueBucket<T> {
  div: string | undefined;
  leagueName: string | undefined;
  matches: T[];
}

interface LeagueUniverseBucketIndex<T> {
  buckets: Array<LeagueBucket<T>>;
  epoch: number;
  queryCache: Map<string, T[]>;
}

const leagueUniverseBucketCache = new WeakMap<object, LeagueUniverseBucketIndex<any>>();

function getOrBuildLeagueBucketIndex<T extends { div?: string; leagueName?: string }>(
  allMatches: T[]
): LeagueUniverseBucketIndex<T> {
  let idx = leagueUniverseBucketCache.get(allMatches) as LeagueUniverseBucketIndex<T> | undefined;
  if (idx) {
    if (idx.epoch !== leagueMapperEpoch) {
      idx.queryCache.clear();
      idx.epoch = leagueMapperEpoch;
    }
    return idx;
  }

  const byKey = new Map<string, LeagueBucket<T>>();
  for (let i = 0; i < allMatches.length; i++) {
    const m = allMatches[i];
    const div = m.div;
    const leagueName = m.leagueName;
    const key = `${div || ''}\u0000${leagueName || ''}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { div, leagueName, matches: [] };
      byKey.set(key, bucket);
    }
    bucket.matches.push(m);
  }

  idx = {
    buckets: Array.from(byKey.values()),
    epoch: leagueMapperEpoch,
    queryCache: new Map<string, T[]>(),
  };
  leagueUniverseBucketCache.set(allMatches, idx);
  return idx;
}

/**
 * WeakMap-indexed league filter matching:
 * `(targetLeague && matchesLeague(m.div, m.leagueName, targetLeague)) || (targetLeagueName && matchesLeague(m.div, m.leagueName, targetLeagueName))`
 * Tests only unique league headers (~100-250) instead of scanning all 25k+ rows per call.
 */
export function getMatchesForLeague<T extends { div?: string; leagueName?: string }>(
  allMatches: T[],
  league?: string,
  leagueName?: string
): T[] {
  if (!allMatches || allMatches.length === 0) return [];
  const targetLeague = league && league !== 'ALL' ? league : '';
  const targetLeagueName = leagueName && leagueName !== 'ALL' ? leagueName : '';
  if (!targetLeague && !targetLeagueName) return [];

  const idx = getOrBuildLeagueBucketIndex(allMatches);
  const qKey = `${targetLeague}\u0000${targetLeagueName}`;
  const cached = idx.queryCache.get(qKey);
  if (cached) return cached;

  const matchedBuckets: Array<LeagueBucket<T>> = [];
  let totalLen = 0;
  for (let i = 0; i < idx.buckets.length; i++) {
    const b = idx.buckets[i];
    if (
      (targetLeague && matchesLeague(b.div, b.leagueName, targetLeague)) ||
      (targetLeagueName && matchesLeague(b.div, b.leagueName, targetLeagueName))
    ) {
      matchedBuckets.push(b);
      totalLen += b.matches.length;
    }
  }

  let out: T[];
  if (matchedBuckets.length === 0) {
    out = [];
  } else if (matchedBuckets.length === 1) {
    // Direct reference to single disjoint bucket (0 extra array allocation, preserves original order)
    out = matchedBuckets[0].matches;
  } else {
    // Preserve exact filter order only if needed? Order-invariant for historical context, or push buckets:
    out = new Array<T>(totalLen);
    let pos = 0;
    for (let i = 0; i < matchedBuckets.length; i++) {
      const arr = matchedBuckets[i].matches;
      for (let j = 0; j < arr.length; j++) {
        out[pos++] = arr[j];
      }
    }
  }

  if (idx.queryCache.size >= 120) {
    idx.queryCache.clear();
  }
  idx.queryCache.set(qKey, out);
  return out;
}

/**
 * Fast O(unique leagues) check whether any match in `allMatches` satisfies `matchesLeague(m.div, m.leagueName, targetQuery)`.
 */
export function hasAnyMatchesForLeague<T extends { div?: string; leagueName?: string }>(
  allMatches: T[],
  targetQuery?: string
): boolean {
  if (!allMatches || allMatches.length === 0) return false;
  if (!targetQuery || targetQuery === 'ALL') return true;
  const idx = getOrBuildLeagueBucketIndex(allMatches);
  for (let i = 0; i < idx.buckets.length; i++) {
    const b = idx.buckets[i];
    if (matchesLeague(b.div, b.leagueName, targetQuery)) {
      return true;
    }
  }
  return false;
}

// Cold-start seed: canonical Melbet entries, so mapping works before the first
// live Melbet fetch. registerMelbetLeagues() still replaces this wholesale
// when the live fetch runs (live wins). Placed at the end of the module so
// the alias/match caches it clears are already initialised.
registerMelbetLeagues(
  getCanonicalLeagues()
    .filter((l) => l.melbetChampId != null && l.melbetRawTitle)
    .map((l) => ({
      champId: l.melbetChampId as number,
      code: l.code,
      name: l.name,
      rawTitle: l.melbetRawTitle as string,
      country: l.country,
      aliases: [l.code],
    }))
);
