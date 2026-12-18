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

import { GLOBAL_LEAGUES_DATASET } from './globalLeaguesDataset.js';
import { isKnownVolatileLeague } from './volatileLeagues.js';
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

// Pre-index global leagues as fallback for cold-start before Melbet list loads
const DATASET_BY_CODE = new Map<string, typeof GLOBAL_LEAGUES_DATASET[0]>();
const DATASET_BY_CLEAN_NAME = new Map<string, typeof GLOBAL_LEAGUES_DATASET[0]>();

for (const l of GLOBAL_LEAGUES_DATASET) {
  if (l.code) DATASET_BY_CODE.set(l.code.toUpperCase(), l);
  if (l.name) DATASET_BY_CLEAN_NAME.set(cleanStr(l.name), l);
}

// Dynamic Melbet canonical league registry (primary source of truth once populated)
let REGISTERED_MELBET_LEAGUES: RegisteredMelbetLeague[] = [];
const MELBET_BY_CODE = new Map<string, RegisteredMelbetLeague>();
const MELBET_BY_ALIAS = new Map<string, RegisteredMelbetLeague>();
const MELBET_BY_COUNTRY_TITLE = new Map<string, RegisteredMelbetLeague>();
const MELBET_BY_GLOBAL_TITLE = new Map<string, RegisteredMelbetLeague>();

export function registerMelbetLeagues(leagues: RegisteredMelbetLeague[]): void {
  REGISTERED_MELBET_LEAGUES = Array.isArray(leagues) ? leagues.slice() : [];
  MELBET_BY_CODE.clear();
  MELBET_BY_ALIAS.clear();
  MELBET_BY_COUNTRY_TITLE.clear();
  MELBET_BY_GLOBAL_TITLE.clear();
  CLEAN_ALIASES_CACHE.clear();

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

  // Check in Global Leagues Dataset (fallback / legacy code aliases)
  const fromCode = DATASET_BY_CODE.get(rawUp);
  if (fromCode) {
    found.add(fromCode.code.toUpperCase());
    found.add(cleanStr(fromCode.name).toUpperCase());
    if (fromCode.country) {
      found.add(cleanStr(`${fromCode.country}_${fromCode.name}`).toUpperCase());
    }
    if (fromCode.reep_id) found.add(fromCode.reep_id.toUpperCase());
  }

  const fromName = DATASET_BY_CLEAN_NAME.get(cleanStr(query));
  if (fromName) {
    found.add(fromName.code.toUpperCase());
    found.add(cleanStr(fromName.name).toUpperCase());
    if (fromName.country) {
      found.add(cleanStr(`${fromName.country}_${fromName.name}`).toUpperCase());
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

/**
 * Tests whether a fixture/match belongs to the requested league query
 */
export function matchesLeague(
  itemLeague: string | undefined,
  itemLeagueName: string | undefined,
  targetQuery: string | undefined
): boolean {
  if (!targetQuery || targetQuery === 'ALL') return true;

  const cleanTarget = cleanStr(targetQuery);
  const cleanItem = itemLeague ? cleanStr(itemLeague) : '';
  const cleanName = itemLeagueName ? cleanStr(itemLeagueName) : '';

  if ((cleanItem && cleanItem === cleanTarget) || (cleanName && cleanName === cleanTarget)) return true;

  const aliases = getCleanLeagueAliases(targetQuery);
  for (const alias of aliases) {
    if (cleanItem && cleanItem === alias) return true;
    if (cleanName && cleanName === alias) return true;
    if (alias.length >= 3 && cleanItem && (cleanItem.includes(alias) || alias.includes(cleanItem))) return true;
    if (alias.length >= 3 && cleanName && (cleanName.includes(alias) || alias.includes(cleanName))) return true;
  }

  // Check if target matches global dataset reference
  const ref = DATASET_BY_CODE.get(targetQuery.toUpperCase().trim()) || DATASET_BY_CLEAN_NAME.get(cleanTarget);
  if (ref) {
    const refName = cleanStr(ref.name);
    const refCountryName = ref.country ? cleanStr(`${ref.country}_${ref.name}`) : '';
    if (refCountryName && ((cleanItem && cleanItem === refCountryName) || (cleanName && cleanName === refCountryName))) {
      return true;
    }
    if (!ref.country && refName && ((cleanItem && cleanItem === refName) || (cleanName && cleanName === refName))) {
      return true;
    }
  }

  return false;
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

  for (const countryName of MINOR_NON_DATA_COUNTRIES) {
    if (combined.includes(countryName)) return true;
  }

  return MINOR_AMATEUR_LEAGUE_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Checks whether a league/tournament belongs to an excluded competition (simulation/virtual/esports, USA MLS, known volatile leagues, amateur/youth, or fake matches).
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

  if (isKnownVolatileLeague(league) || isKnownVolatileLeague(leagueName)) {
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

  if (
    codeLower === 'mls' ||
    codeLower === 'mls1' ||
    codeLower.startsWith('usa_mls') ||
    codeLower.startsWith('usa_msl') ||
    codeLower.startsWith('usa_major_league_soccer')
  ) {
    return true;
  }

  if (urlLower.includes('/football/usa/mls')) {
    return true;
  }

  if (
    nameLower.includes('major league soccer') ||
    nameLower.includes('usa: mls') ||
    nameLower.includes('usa: msl')
  ) {
    return true;
  }

  if (
    countryLower === 'usa' &&
    (/\bmls\b/i.test(nameLower) || /\bmsl\b/i.test(nameLower) || nameLower.includes('major league soccer'))
  ) {
    return true;
  }

  // Completely exclude Brazil, Liberia, Cameroon, and Iraq everywhere
  if (
    countryLower === 'brazil' ||
    countryLower === 'liberia' ||
    countryLower === 'cameroon' ||
    countryLower === 'iraq' ||
    codeLower.startsWith('bra') ||
    codeLower.startsWith('lbr') ||
    codeLower.startsWith('cmr') ||
    codeLower.startsWith('irq') ||
    urlLower.includes('/football/brazil') ||
    urlLower.includes('/football/liberia') ||
    urlLower.includes('/football/cameroon') ||
    urlLower.includes('/football/iraq') ||
    nameLower.includes('brazil') ||
    nameLower.includes('brasileirao') ||
    nameLower.includes('campeonato brasileiro') ||
    nameLower.includes('liberia') ||
    nameLower.includes('cameroon') ||
    nameLower.includes('iraq')
  ) {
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

/**
 * Segregates high-variance novelty small-sided leagues, youth/reserve tiers,
 * and women's competitions from standard senior 11v11 men's baselines.
 */
export function classifyLeagueTier(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null
): LeagueScoringTier {
  const text = [league, leagueName, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return 'SENIOR_11V11';
  if (NOVELTY_SMALL_SIDED_PATTERN.test(text)) return 'NOVELTY_SMALL_SIDED';
  if (YOUTH_ACADEMY_PATTERN.test(text)) return 'YOUTH_ACADEMY';
  if (WOMEN_SENIOR_PATTERN.test(text) || /\(\s*[wf]\s*\)/i.test(text) || /\s[wf]$/i.test(text)) return 'WOMEN_SENIOR';
  return 'SENIOR_11V11';
}

const FRIENDLY_COMP_PATTERN = /\b(?:friendly|friendlies|club\s+friendly)\b/i;
const NEUTRAL_OR_CUP_COMP_PATTERN =
  /\b(?:nations\s+league|qualification|qualifiers|world\s+cup|euro\s+u|afcon|africa\s+cup|asian\s+cup|concacaf|copa\s+america|play\s*offs?|play-?in|preliminary|trophy|fa\s+cup|copa|pokal|coupe|coppa)\b/i;

/**
 * Returns empirical home-advantage dampening scale by competition format.
 * Standard domestic home/away leagues = 1.00; cups & qualifiers = 0.72; friendlies = 0.50.
 */
export function getCompetitionHomeAdvantageScale(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null
): number {
  const text = [league, leagueName, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return 1.0;
  if (FRIENDLY_COMP_PATTERN.test(text)) return 0.50;
  if (NEUTRAL_OR_CUP_COMP_PATTERN.test(text)) return 0.72;
  return 1.0;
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

  const matchesCountry = (l: (typeof GLOBAL_LEAGUES_DATASET)[number]) =>
    l.country?.toLowerCase() === countryLower ||
    countryLower === 'international' ||
    (countryLower === '' && l.country?.toLowerCase() === 'europe');

  // 1. Exact / space-normalized league name match (fallback / canonical short codes like E0, SP1, D1, I1, F1, UCL)
  const exactMatch = GLOBAL_LEAGUES_DATASET.find((l) => {
    const ln = l.name.toLowerCase();
    return (ln === cleanedLower || ln.replace(/\s+/g, '') === cleanedCompact) && matchesCountry(l);
  });
  if (exactMatch) {
    return { code: exactMatch.code, name: exactMatch.name };
  }

  // 2. Fallback to substring match in Global Leagues Dataset
  if (cleanedLower.length > 0) {
    const subMatch = GLOBAL_LEAGUES_DATASET.find(
      (l) => l.name.toLowerCase().includes(cleanedLower) && matchesCountry(l)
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
    const dsByNameCode = DATASET_BY_CODE.get(rawName.toUpperCase());
    if (dsByNameCode) return dsByNameCode.name;
    // If rawName looks like a snake_case slug (e.g. "england_premier_league"), convert nicely
    if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(rawName)) {
      const mapped = REVERSE_MAPPING[rawName.toLowerCase()];
      if (mapped && DATASET_BY_CODE.has(mapped)) {
        return DATASET_BY_CODE.get(mapped)!.name;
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
    const ds = DATASET_BY_CODE.get(up);
    if (ds) return ds.name;

    const slug = MAPPING[up] || cleanStr(rawCode);
    const revCode = REVERSE_MAPPING[slug];
    if (revCode && DATASET_BY_CODE.has(revCode)) {
      return DATASET_BY_CODE.get(revCode)!.name;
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


