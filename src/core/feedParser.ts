import {
  HeadToHeadMatchRecord,
  HeadToHeadMeasurement,
  HistoricalMatch,
  LeagueStandingEntry,
  LeagueStandingGroup,
  TeamFormMatch,
} from './types.js';
import { getCurrentSeason, getStandardDateStr, normalizeDateStr } from './dateUtils.js';
import { classifyLeagueTier, isExcludedLeague, isSimulationLeague, mapTournamentToLeagueCode, resolveDisplayCompetitionName } from './leagueMapper.js';

export const H2H_PARSER_VERSION = 4;

export interface CompetitionContext {
  div?: string | null;
  leagueName?: string | null;
  stage?: string | null;
}

export function isPopulatedH2HMeasurement(m?: HeadToHeadMeasurement | null): boolean {
  if (!m) return false;
  return Boolean(
    (m.matchesCount ?? 0) > 0 ||
      (m.homeRecentMatches && m.homeRecentMatches.length > 0) ||
      (m.awayRecentMatches && m.awayRecentMatches.length > 0) ||
      (m.recentH2H && m.recentH2H.length > 0)
  );
}

/**
 * Aligns a cached HeadToHeadMeasurement so its home/away perspective matches (fixtureHomeTeam, fixtureAwayTeam).
 * Returns null if the team pair contradicts both direct and swapped alignments.
 */
export function alignH2HMeasurementToFixture(
  m: HeadToHeadMeasurement,
  fixtureHomeTeam?: string,
  fixtureAwayTeam?: string
): HeadToHeadMeasurement | null {
  if (!m) return null;
  if (!fixtureHomeTeam || !fixtureAwayTeam || (!m.homeClub && !m.awayClub)) {
    return m;
  }
  const alignment = resolveFixtureAlignment(
    fixtureHomeTeam,
    fixtureAwayTeam,
    m.homeClub,
    m.awayClub
  );
  if (!alignment.matched) {
    return null;
  }
  if (alignment.isHomeFixture) {
    return {
      ...m,
      homeClub: fixtureHomeTeam,
      awayClub: fixtureAwayTeam,
    };
  }
  return {
    ...m,
    homeClub: fixtureHomeTeam,
    awayClub: fixtureAwayTeam,
    homeWins: m.awayWins,
    awayWins: m.homeWins,
    homeGoalsAvg: m.awayGoalsAvg,
    awayGoalsAvg: m.homeGoalsAvg,
    h2hMultiplierHome: m.h2hMultiplierAway,
    h2hMultiplierAway: m.h2hMultiplierHome,
    homeRecentMatches: m.awayRecentMatches || [],
    awayRecentMatches: m.homeRecentMatches || [],
  };
}

export interface ScrapedRawMatch {
  matchId: string;
  timestamp: number;
  tournament: string;
  country: string;
  leagueUrl?: string;
  tournamentId?: string;
  tournamentStageId?: string;
  tournamentTemplateId?: string;
  homeTeam: string;
  awayTeam: string;
  homeParticipantId?: string;
  awayParticipantId?: string;
  homeBadge?: string;
  awayBadge?: string;
  statusCode: string;
  periodCode?: string;
  homeScore?: number;
  awayScore?: number;
  homeHtScore?: number;
  awayHtScore?: number;
  statistics?: any[];
  minute?: number;
}

export interface FlashscoreTournamentMeta {
  tournament: string;
  country: string;
  leagueUrl?: string;
  tournamentId?: string;
  tournamentStageId?: string;
  tournamentTemplateId?: string;
}

const TEAM_AFFIX_REGEX = /\b(fc|cf|sc|ac|fk|sk|sv|vfb|fsv|rb|bsc|tsg|vfl|spvgg|as|ss|us|cd|ud|sd|rc|ca|cp|afc|cs|cdu|univ|kv|kvc|ksv|asd|lr|calcio|shb|de|da|do|del|la|le|al|el|of|the|club|palloseura|04|05|96|1899|1904|1905)\b/gi;
const TEAM_AFFIX_SET = new Set([
  'fc', 'cf', 'sc', 'ac', 'fk', 'sk', 'sv', 'vfb', 'fsv', 'rb', 'bsc', 'tsg', 'vfl', 'spvgg',
  'as', 'ss', 'us', 'cd', 'ud', 'sd', 'rc', 'ca', 'cp', 'afc', 'cs', 'cdu', 'univ',
  'kv', 'kvc', 'ksv', 'asd', 'lr', 'calcio', 'shb',
  'de', 'da', 'do', 'del', 'la', 'le', 'al', 'el', 'of', 'the', 'club', 'palloseura',
  '04', '05', '96', '1899', '1904', '1905',
]);
const CONFLICTING_CLUB_TOKENS = new Set([
  'rayo', 'real', 'atletico', 'athletic', 'atletic', 'inter', 'sporting', 'deportivo', 'racing',
  'dynamo', 'dinamo', 'lokomotiv', 'spartak', 'cska', 'olympique', 'olympic', 'cape', 'guayaquil',
  'miami', 'rangers', 'celtic', 'star', 'academy', 'youth', 'junior', 'juniors', 'juvenil',
  'reserve', 'reserves', 'res', 'promesas', 'castilla', 'mestalla', 'fabril', 'vetusta',
  'mirandilla', 'sanse', 'primavera', 'jong', 'futsal', 'beach', 'indoor', 'kings',
  'women', 'woman', 'femenino', 'femenina', 'femenil', 'feminin', 'feminine', 'frauen',
  'vrouwen', 'damer', 'kvinner', 'donne', 'femminile', 'ladies', 'girls',
  'sarandi', 'tula', 'montevideo', 'tivat', 'dzerzhinsk', 'ceska',
]);
const TRAILING_CLUB_SUFFIX_TOKENS = new Set([
  'united', 'city', 'town', 'county', 'rovers', 'wanderers', 'forest', 'villa', 'albion',
  'athletic', 'wednesday', 'hotspur', 'argyle', 'orient', 'stanley', 'dons', 'palace',
  'harriers', 'alexandra', 'north', 'end',
]);
// Bare city tokens that host multiple distinct top-flight/EFL clubs sharing the same city name
const AMBIGUOUS_MULTI_CLUB_CITIES = new Set([
  'manchester', 'sheffield', 'bristol', 'dundee', 'madrid', 'milan', 'lisbon', 'munich',
  'berlin', 'prague', 'belgrade', 'athens', 'istanbul', 'bucharest', 'sofia', 'glasgow',
  'belfast', 'london', 'rome', 'turin', 'seville', 'genoa', 'verona', 'krakow', 'rotterdam',
  'vienna', 'zurich', 'geneva', 'cairo', 'tehran', 'riyadh', 'jeddah', 'dubai',
]);
const WOMEN_SUFFIX_STRIP_REGEX = /\b(?:women(?:'?s)?|woman|femenin[oa]|femenil|feminin[ae]?|frauen|vrouwen|damer|kvinner|donne|femminile|ladies|girls|w|f)\b/gi;
const COUNTRY_PAREN_REGEX = /\(\s*(?!(?:w|f|fem|femenino|femenina|frauen|vrouwen|ladies|women|u\s*-?\s*\d{2}|b|c|ii|iii|iv|2|3|res|reserves|youth|juv|juvenil|jong|atletic|castilla)\b)[a-z]{3,}\s*\)/gi;

export type TeamCategory = string;

const RESERVE_NAME_SUFFIX_PATTERNS = [
  { regex: /\b(?:barcelona|barca)\s+atletic\b/, tag: 'RESERVE_B' },
  { regex: /\breal\s+madrid\s+castilla\b/, tag: 'RESERVE_B' },
  { regex: /\bvalencia\s+mestalla\b/, tag: 'RESERVE_B' },
  { regex: /\bosasuna\s+promesas\b/, tag: 'RESERVE_B' },
  { regex: /\bsevilla\s+atletico\b/, tag: 'RESERVE_B' },
  { regex: /\bbilbao\s+athletic\b/, tag: 'RESERVE_B' },
  { regex: /\bbetis\s+deportivo\b/, tag: 'RESERVE_B' },
  { regex: /\breal\s+oviedo\s+vetusta\b/, tag: 'RESERVE_B' },
  { regex: /\bcadiz\s+mirandilla\b/, tag: 'RESERVE_B' },
  { regex: /\bdeportivo\s+fabril\b/, tag: 'RESERVE_B' },
  { regex: /\breal\s+sociedad\s+sanse\b/, tag: 'RESERVE_B' },
];

const EXTRACT_TEAM_CATEGORY_CACHE = new Map<string, TeamCategory>();
const RESOLVE_TEAM_COHORT_CACHE = new Map<string, TeamCategory>();

/**
 * Extracts a composite squad category encoding gender, format, youth age group, and reserve team level.
 * Guarantees Senior Men, Women, Women B/Youth, U17, U19, U21, U23, B/II/Atletic, C/III, and Futsal never cross-match.
 */
export function extractTeamCategory(name?: string): TeamCategory {
  if (!name) return 'SENIOR';
  const raw = String(name).trim();
  if (!raw) return 'SENIOR';

  const cached = EXTRACT_TEAM_CATEGORY_CACHE.get(raw);
  if (cached !== undefined) return cached;

  const withoutCountry = raw.replace(COUNTRY_PAREN_REGEX, ' ');
  const spaced = normSpacedTeam(withoutCountry);
  const rawLower = raw.toLowerCase();

  let result: TeamCategory | undefined;

  // Small-sided / novelty sports (Futsal, Beach Soccer, Indoor, Kings League)
  if (/\b(?:futsal|beach\s*soccer|indoor|7v7|6v6|kings?\s*(?:league|cup|world)|baller\s*league)\b/.test(spaced)) {
    result = 'SMALL_SIDED';
  } else {
    // Axis 1: Women / Gender marker
    const isWomen =
      /\b(?:women(?:'?s)?|woman|femenin[oa]|femenil|feminin[ae]?|frauen|vrouwen|damer|kvinner|donne|femminile|ladies|girls)\b/.test(spaced) ||
      /\(\s*(?:w|f|fem|femenino|femenina|frauen|vrouwen|ladies)\s*\)/i.test(rawLower) ||
      /(?:^|\s)(?:w|f)$/.test(spaced);

    // Axis 2: Youth / Age group marker (U10..U23, Under 10..23, Jong, Juvenil, Primavera, Academy, Youth)
    let ageOrReserve = '';
    const youthAgeMatch = spaced.match(/\b(?:u|under)\s*(1[0-9]|2[0-3])\b/);
    if (youthAgeMatch) {
      ageOrReserve = `YOUTH_${youthAgeMatch[1]}`;
    } else if (/\bjong\b/.test(spaced)) {
      ageOrReserve = 'YOUTH_JONG';
    } else if (/\b(?:youth|juvenil|junior|academy|primavera|next\s*gen|development)\b/.test(spaced)) {
      ageOrReserve = 'YOUTH_GENERIC';
    }

    // Axis 3: Reserve / B / II / C / III / IV / Atletic / Castilla marker
    if (!ageOrReserve) {
      for (const pat of RESERVE_NAME_SUFFIX_PATTERNS) {
        if (pat.regex.test(spaced)) {
          ageOrReserve = pat.tag;
          break;
        }
      }
    }
    if (!ageOrReserve) {
      // Handle patterns like "Barcelona B W" where a gender marker trails the reserve marker
      const tokensNoGender = spaced
        .split(' ')
        .filter(Boolean)
        .filter((t, idx, arr) => {
          if (idx === arr.length - 1 && isWomen && (t === 'w' || t === 'f' || t === 'women' || t === 'femenino' || t === 'femenina' || t === 'frauen' || t === 'vrouwen' || t === 'ladies')) {
            return false;
          }
          return true;
        });
      if (tokensNoGender.length >= 2) {
        const last = tokensNoGender[tokensNoGender.length - 1];
        if (last === 'b' || last === 'ii' || last === '2' || last === 'res' || last === 'reserve' || last === 'reserves' || last === '2nd') {
          ageOrReserve = 'RESERVE_B';
        } else if (last === 'c' || last === 'iii' || last === '3') {
          ageOrReserve = 'RESERVE_C';
        } else if (last === 'iv' || last === '4') {
          ageOrReserve = 'RESERVE_IV';
        }
      }
    }
    if (!ageOrReserve) {
      const parenRes = rawLower.match(/\(\s*(b|c|ii|iii|iv|2|3|res|reserves|youth|juv|juvenil|jong)\s*\)/i);
      if (parenRes) {
        const m = parenRes[1].toLowerCase();
        if (m === 'b' || m === 'ii' || m === '2' || m === 'res' || m === 'reserves') ageOrReserve = 'RESERVE_B';
        else if (m === 'c' || m === 'iii' || m === '3') ageOrReserve = 'RESERVE_C';
        else if (m === 'iv') ageOrReserve = 'RESERVE_IV';
        else if (m === 'jong') ageOrReserve = 'YOUTH_JONG';
        else ageOrReserve = 'YOUTH_GENERIC';
      }
    }

    if (isWomen && ageOrReserve) result = `WOMEN_${ageOrReserve}`;
    else if (isWomen) result = 'WOMEN';
    else if (ageOrReserve) result = ageOrReserve;
    else result = 'SENIOR';
  }

  if (EXTRACT_TEAM_CATEGORY_CACHE.size > 8000) {
    EXTRACT_TEAM_CATEGORY_CACHE.clear();
  }
  EXTRACT_TEAM_CATEGORY_CACHE.set(raw, result);
  return result;
}

/**
 * Resolves the strict team cohort combining BOTH team-name markers and competition/league tier.
 * Ensures a bare team name like "Barcelona" inside a Youth, Women, or Futsal competition never merges into Senior Men.
 */
export function resolveTeamCohort(
  teamName?: string,
  competition?: CompetitionContext | string | null
): TeamCategory {
  if (!competition) return extractTeamCategory(teamName);

  const compDiv = typeof competition === 'string' ? undefined : competition.div;
  const compName = typeof competition === 'string' ? competition : competition.leagueName;
  const compStage = typeof competition === 'string' ? undefined : competition.stage;
  if (!compDiv && !compName && !compStage) return extractTeamCategory(teamName);

  const cacheKey = `${teamName || ''}\u0000${compDiv || ''}\u0000${compName || ''}\u0000${compStage || ''}`;
  const cached = RESOLVE_TEAM_COHORT_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const baseCat = extractTeamCategory(teamName);
  const compText = [compDiv, compName, compStage].filter(Boolean).join(' ').toLowerCase().replace(/[_-]+/g, ' ');
  let result = baseCat;
  if (compText) {
    const tier = classifyLeagueTier(compDiv, compName, compStage);
    if (tier === 'NOVELTY_SMALL_SIDED') {
      result = 'SMALL_SIDED';
    } else if (tier === 'WOMEN_SENIOR' && !baseCat.startsWith('WOMEN')) {
      // Only upgrade SENIOR (or un-aged categories) with explicit competition tier info
      result = baseCat === 'SENIOR' ? 'WOMEN' : `WOMEN_${baseCat}`;
    } else if (tier === 'YOUTH_ACADEMY') {
      const compAgeMatch = compText.match(/\b(?:u|under)\s*-?\s*(1[0-9]|2[0-3])\b/);
      const compAgeCat = compAgeMatch ? `YOUTH_${compAgeMatch[1]}` : 'YOUTH_GENERIC';
      if (baseCat === 'SENIOR') result = compAgeCat;
      else if (baseCat === 'WOMEN') result = `WOMEN_${compAgeCat}`;
    }
  }

  if (RESOLVE_TEAM_COHORT_CACHE.size > 8000) {
    RESOLVE_TEAM_COHORT_CACHE.clear();
  }
  RESOLVE_TEAM_COHORT_CACHE.set(cacheKey, result);
  return result;
}

/**
 * Builds a cohort-isolated join key so "Barcelona", "Barcelona II", "Barcelona U21", "Barcelona U17", and "Barcelona W"
 * never collide in database joins, caches, or Elo maps.
 */
export function getTeamJoinKey(
  teamName?: string,
  competition?: CompetitionContext | string | null
): string {
  const cohort = resolveTeamCohort(teamName, competition);
  const compact = normCompactTeam(teamName);
  if (!compact) return '';
  return `${cohort}::${compact}`;
}

const EXTRA_LATIN_CHAR_MAP: Record<string, string> = {
  ø: 'o',
  ł: 'l',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
};

export function foldLatinAccents(input?: string): string {
  if (!input) return '';
  return String(input)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[øłßæœđðþıØŁÆŒĐÐÞİ]/g, (ch) => {
      const mapped = EXTRA_LATIN_CHAR_MAP[ch.toLowerCase()];
      return mapped ? (ch === ch.toUpperCase() && ch !== 'ß' ? mapped.toUpperCase() : mapped) : ch;
    });
}

function normCompactTeam(name?: string): string {
  return foldLatinAccents(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normSpacedTeam(name?: string): string {
  if (!name) return '';
  const collapsed = String(name).replace(/\b([A-Za-z])\.([A-Za-z])\.?([A-Za-z])?\.?/g, (m) => m.replace(/\./g, ''));
  const strippedNumberPrefix = collapsed.replace(/^\s*\d+\.\s*/, '');
  const base = foldLatinAccents(strippedNumberPrefix).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return base
    .replace(/\bman\s+(utd|united)\b/g, 'manchester united')
    .replace(/\bman\s+city\b/g, 'manchester city')
    .replace(/\bparis\s+sg\b/g, 'paris saint germain')
    .replace(/\bqpr\b/g, 'queens park rangers')
    .replace(/\bwest\s+brom\b(?!wich)/g, 'west bromwich')
    .replace(/\bsporting\s+clube\s+de\s+portugal\b/g, 'sporting cp')
    .replace(/\bsporting\s+lisbon\b/g, 'sporting cp')
    .replace(/\bwolves\b/g, 'wolverhampton')
    .replace(/\bdag\s+red\b/g, 'dagenham redbridge')
    .replace(/\breal\s+betis\b/g, 'betis')
    .replace(/\bhellas\s+verona\b/g, 'verona')
    .replace(/\bvirtus\s+entella\b/g, 'entella')
    .replace(/\bcitta\s+di\s+palermo\b/g, 'palermo')
    .replace(/\bsint\s+truidense\b/g, 'saint truiden')
    .replace(/\bstandard\s+liege\b/g, 'saint liege')
    .replace(/\boud\s+heverlee\s+leuven\b/g, 'leuven')
    .replace(/\broyal\s+antwerp\b/g, 'antwerp')
    .replace(/\bzulte\s+waregem\b/g, 'waregem')
    .replace(/\br\s+charleroi\b/g, 'charleroi')
    .replace(/\bshafa\s+baku\b/g, 'safa baku');
}

function normCoreTeam(name?: string): string {
  return normSpacedTeam(name).replace(TEAM_AFFIX_REGEX, ' ').replace(/\s+/g, ' ').trim();
}

const COMMON_TEAM_TOKEN_SYNONYMS: Record<string, string> = {
  utd: 'united',
  u: 'united',
  st: 'saint',
  athl: 'athletic',
  ath: 'athletic',
  atl: 'athletic',
  atlet: 'athletic',
  atletico: 'athletic',
  wed: 'wednesday',
  alb: 'albion',
  wand: 'wanderers',
  rov: 'rovers',
  dep: 'deportivo',
  deport: 'deportivo',
  sp: 'sporting',
  inter: 'internazionale',
  cty: 'city',
  munchen: 'munich',
  gladbach: 'monchengladbach',
  wolves: 'wolverhampton',
  sheff: 'sheffield',
  nottm: 'nottingham',
  psg: 'parissaintgermain',
  rb: 'rasenballsport',
  mk: 'miltonkeynes',
  milton: 'miltonkeynes',
  keynes: 'miltonkeynes',
  kups: 'kuopion',
  hearts: 'heart',
  midlothian: 'heart',
  cologne: 'koln',
  univ: 'universitatea',
  kauno: 'kaunas',
  nec: 'nijmegen',
};

interface TeamProfile {
  category: TeamCategory;
  compact: string;
  canonicalCompact: string;
  coreCompact: string;
  spaced: string;
  padded: string;
  tokens: string[];
  canonicalTokens: string[];
  canonicalTokenSet: Set<string>;
  shortNormKey: string;
  coreTokens: string[];
  coreTokenSet: Set<string>;
}

const teamProfileCache = new Map<string, TeamProfile>();

function getTeamProfile(name?: string): TeamProfile | null {
  if (!name) return null;
  const cached = teamProfileCache.get(name);
  if (cached) return cached;

  const raw = String(name).trim();
  if (!raw) return null;

  const category = extractTeamCategory(raw);
  const rawSpaced = normSpacedTeam(raw);
  const spaced = category.startsWith('WOMEN')
    ? rawSpaced.replace(WOMEN_SUFFIX_STRIP_REGEX, ' ').replace(/\s+/g, ' ').trim() || rawSpaced
    : rawSpaced;
  const compact = category.startsWith('WOMEN') ? spaced.replace(/\s+/g, '') : normCompactTeam(raw);
  if (!compact) return null;
  const coreCompact = spaced.replace(TEAM_AFFIX_REGEX, ' ').replace(/\s+/g, '').trim();
  const tokens = spaced.split(' ').filter(Boolean);
  const canonicalTokens = tokens.map((t) => COMMON_TEAM_TOKEN_SYNONYMS[t] || t);
  const canonicalCompact = canonicalTokens.join('');
  const canonicalTokenSet = new Set(canonicalTokens);
  const nonAffixTokens: string[] = [];
  const coreTokens: string[] = [];
  for (let i = 0; i < canonicalTokens.length; i++) {
    const t = canonicalTokens[i];
    if (!TEAM_AFFIX_SET.has(t)) {
      nonAffixTokens.push(t);
      if (t.length >= 2) {
        coreTokens.push(t);
      }
    }
  }
  const shortNormKey = nonAffixTokens.join('');
  const coreTokenSet = new Set(coreTokens);
  const profile: TeamProfile = {
    category,
    compact,
    canonicalCompact,
    coreCompact,
    spaced,
    padded: ` ${spaced} `,
    tokens,
    canonicalTokens,
    canonicalTokenSet,
    shortNormKey,
    coreTokens,
    coreTokenSet,
  };

  if (teamProfileCache.size > 10000) {
    teamProfileCache.clear();
  }
  teamProfileCache.set(name, profile);
  return profile;
}

function isEcuadorBarcelonaScMismatch(pA: TeamProfile, pB: TeamProfile): boolean {
  if (pA.coreCompact !== 'barcelona' || pB.coreCompact !== 'barcelona') return false;
  const aIsSc = pA.tokens.length >= 2 && pA.tokens[pA.tokens.length - 1] === 'sc';
  const bIsSc = pB.tokens.length >= 2 && pB.tokens[pB.tokens.length - 1] === 'sc';
  return aIsSc !== bIsSc;
}

function hasIncompatibleExtraTokens(shorter: TeamProfile, longer: TeamProfile): boolean {
  const shortSet = shorter.canonicalTokenSet;
  let firstMatchIdx = -1;
  let lastMatchIdx = -1;
  for (let i = 0; i < longer.canonicalTokens.length; i++) {
    if (shortSet.has(longer.canonicalTokens[i])) {
      if (firstMatchIdx === -1) firstMatchIdx = i;
      lastMatchIdx = i;
    }
  }
  if (firstMatchIdx > 0) {
    // Reject distinct club prefixes before the shared name (e.g. "Rayo de Barcelona" vs "Barcelona")
    for (let i = 0; i < firstMatchIdx; i++) {
      const tok = longer.canonicalTokens[i];
      if (!TEAM_AFFIX_SET.has(tok) && !/^\d+$/.test(tok)) {
        return true;
      }
    }
  }
  const isAmbiguousCityOnly = AMBIGUOUS_MULTI_CLUB_CITIES.has(shorter.shortNormKey);

  for (let i = 0; i < longer.canonicalTokens.length; i++) {
    const tok = longer.canonicalTokens[i];
    if (shortSet.has(tok)) continue;
    const rawTok = longer.tokens[i];
    // Allow trailing English-style "Athletic" (e.g. "Charlton" <-> "Charlton Athletic", "Wigan" <-> "Wigan Athletic")
    // while strictly blocking prefix "Athletic"/"Atletico"/"Atletic" (e.g. "Atletico Madrid" vs "Madrid").
    if (rawTok === 'athletic' && i > lastMatchIdx && !isAmbiguousCityOnly) {
      continue;
    }
    // Always reject strict conflicting tokens (youth/reserves/women/distinct club prefixes/geo disambiguators)
    if (CONFLICTING_CLUB_TOKENS.has(tok)) {
      return true;
    }
    if (TRAILING_CLUB_SUFFIX_TOKENS.has(tok)) {
      // Allow trailing English-style club suffixes (e.g. "West Ham" <-> "West Ham United", "Leeds" <-> "Leeds United")
      // ONLY when the suffix trails the matched club name AND the shorter name is not an ambiguous multi-club city.
      if (isAmbiguousCityOnly || i <= lastMatchIdx) {
        return true;
      }
    }
  }
  return false;
}

function scoreTeamProfiles(pTarget: TeamProfile, pCand: TeamProfile): number {
  if (pTarget.category !== pCand.category) return 0;
  if (isEcuadorBarcelonaScMismatch(pTarget, pCand)) return 0;
  if (pTarget.compact === pCand.compact) return 1000;
  if (pTarget.canonicalCompact && pCand.canonicalCompact && pTarget.canonicalCompact === pCand.canonicalCompact) return 950;
  if (pTarget.coreCompact && pCand.coreCompact && pTarget.coreCompact === pCand.coreCompact) return 800;

  if (pCand.compact.length >= 3 && pTarget.padded.includes(pCand.padded)) {
    if (!hasIncompatibleExtraTokens(pCand, pTarget)) {
      return 400 + Math.round((pCand.compact.length / pTarget.compact.length) * 100);
    }
    return 0;
  }
  if (pTarget.compact.length >= 3 && pCand.padded.includes(pTarget.padded)) {
    if (!hasIncompatibleExtraTokens(pTarget, pCand)) {
      return 400 + Math.round((pTarget.compact.length / pCand.compact.length) * 100);
    }
    return 0;
  }

  const minLen = Math.min(pTarget.compact.length, pCand.compact.length);
  const maxLen = Math.max(pTarget.compact.length, pCand.compact.length);
  if (
    minLen >= 5 &&
    maxLen > 0 &&
    minLen / maxLen >= 0.65 &&
    (pTarget.compact.includes(pCand.compact) || pCand.compact.includes(pTarget.compact))
  ) {
    const shorter = pTarget.compact.length <= pCand.compact.length ? pTarget : pCand;
    const longer = shorter === pTarget ? pCand : pTarget;
    if (!hasIncompatibleExtraTokens(shorter, longer)) {
      return 100 + Math.round((minLen / maxLen) * 100);
    }
  }

  const setTarget = pTarget.coreTokenSet;
  const setCand = pCand.coreTokenSet;
  if (setTarget.size === 0 || setCand.size === 0) return 0;

  let sharedCount = 0;
  if (setTarget.size <= setCand.size) {
    for (const t of setTarget) {
      if (setCand.has(t)) sharedCount++;
    }
  } else {
    for (const t of setCand) {
      if (setTarget.has(t)) sharedCount++;
    }
  }
  const minTokens = Math.min(setTarget.size, setCand.size);
  const shorter = setTarget.size <= setCand.size ? pTarget : pCand;
  const longer = shorter === pTarget ? pCand : pTarget;
  if (sharedCount > 0 && sharedCount === minTokens && minTokens > 0) {
    if (hasIncompatibleExtraTokens(shorter, longer)) return 0;
    return 300 + sharedCount * 50;
  }
  if (sharedCount >= 2) {
    if (hasIncompatibleExtraTokens(shorter, longer)) return 0;
    return 200 + sharedCount * 40;
  }

  return 0;
}

/**
 * Scores how strongly two team names refer to the same club/national team.
 * Prevents category cross-contamination (Senior vs U19/W/B) and short substring collisions.
 */
export function teamMatchScore(targetName?: string, candidateName?: string): number {
  const pTarget = getTeamProfile(targetName);
  const pCand = getTeamProfile(candidateName);
  if (!pTarget || !pCand) return 0;
  return scoreTeamProfiles(pTarget, pCand);
}

/**
 * Determines whether targetTeam played as HOME or AWAY in a match, comparing specificity against both sides.
 */
export function resolveTeamSide(
  targetTeam?: string,
  matchHome?: string,
  matchAway?: string
): 'HOME' | 'AWAY' | null {
  const homeScore = teamMatchScore(targetTeam, matchHome);
  const awayScore = teamMatchScore(targetTeam, matchAway);
  if (homeScore === 0 && awayScore === 0) return null;
  return homeScore >= awayScore ? 'HOME' : 'AWAY';
}

interface TeamIndexEntry<T> {
  rawName: string;
  profile: TeamProfile;
  matches: T[];
}

interface TeamCohortBucket<T> {
  byCompact: Map<string, TeamIndexEntry<T>[]>;
  byCanonicalCompact: Map<string, TeamIndexEntry<T>[]>;
  byCoreCompact: Map<string, TeamIndexEntry<T>[]>;
  byToken: Map<string, TeamIndexEntry<T>[]>;
  byHead5: Map<string, TeamIndexEntry<T>[]>;
  byGram5: Map<string, TeamIndexEntry<T>[]>;
}

interface TeamUniverseIndex<T> {
  byCohort: Map<TeamCategory, TeamCohortBucket<T>>;
  resultCache: Map<string, T[]>;
}

const teamUniverseIndexCache = new WeakMap<object, TeamUniverseIndex<any>>();

function pushBucketItem<T>(map: Map<string, TeamIndexEntry<T>[]>, key: string, item: TeamIndexEntry<T>): void {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    map.set(key, [item]);
  } else if (arr[arr.length - 1] !== item) {
    arr.push(item);
  }
}

/**
 * Builds (once per universe array, WeakMap-cached) the cohort-isolated
 * team index used by getTeamHistoricalMatches and by
 * diagnoseTeamHistoryMiss (Fix 8). Extracted so the diagnostic can reuse
 * the exact same buckets instead of rebuilding them.
 */
function getOrBuildTeamUniverseIndex<
  T extends { homeTeam: string; awayTeam: string; div?: string; leagueName?: string; stage?: string }
>(allMatches: T[]): TeamUniverseIndex<T> {
  let index = teamUniverseIndexCache.get(allMatches) as TeamUniverseIndex<T> | undefined;
  if (index) return index;

  const byKey = new Map<string, TeamIndexEntry<T>>();
  const byCohort = new Map<TeamCategory, TeamCohortBucket<T>>();

  const getOrCreateCohortBucket = (cohort: TeamCategory): TeamCohortBucket<T> => {
    let cb = byCohort.get(cohort);
    if (!cb) {
      cb = {
        byCompact: new Map(),
        byCanonicalCompact: new Map(),
        byCoreCompact: new Map(),
        byToken: new Map(),
        byHead5: new Map(),
        byGram5: new Map(),
      };
      byCohort.set(cohort, cb);
    }
    return cb;
  };

  const addMatchForTeam = (raw: string, match: T) => {
    if (!raw) return;
    const cohort = resolveTeamCohort(raw, {
      div: match.div,
      leagueName: match.leagueName,
      stage: match.stage,
    });
    const bucketKey = `${cohort}::${raw}`;
    let entry = byKey.get(bucketKey);
    if (!entry) {
      const baseProfile = getTeamProfile(raw);
      if (!baseProfile) return;
      const profile: TeamProfile =
        baseProfile.category === cohort ? baseProfile : { ...baseProfile, category: cohort };
      entry = { rawName: raw, profile, matches: [] };
      byKey.set(bucketKey, entry);

      const cb = getOrCreateCohortBucket(cohort);
      pushBucketItem(cb.byCompact, profile.compact, entry);
      if (profile.canonicalCompact) pushBucketItem(cb.byCanonicalCompact, profile.canonicalCompact, entry);
      if (profile.coreCompact) pushBucketItem(cb.byCoreCompact, profile.coreCompact, entry);
      for (let t = 0; t < profile.canonicalTokens.length; t++) {
        pushBucketItem(cb.byToken, profile.canonicalTokens[t], entry);
      }
      if (profile.compact.length >= 5) {
        pushBucketItem(cb.byHead5, profile.compact.slice(0, 5), entry);
        const maxStart = profile.compact.length - 5;
        for (let g = 0; g <= maxStart; g++) {
          pushBucketItem(cb.byGram5, profile.compact.slice(g, g + 5), entry);
        }
      }
    }
    const list = entry.matches;
    if (list[list.length - 1] !== match) {
      list.push(match);
    }
  };

  for (let i = 0; i < allMatches.length; i++) {
    const m = allMatches[i];
    addMatchForTeam(m.homeTeam, m);
    if (m.awayTeam !== m.homeTeam) {
      addMatchForTeam(m.awayTeam, m);
    }
  }

  index = {
    byCohort,
    resultCache: new Map<string, T[]>(),
  };
  teamUniverseIndexCache.set(allMatches, index);
  return index;
}

export interface TeamHistoryMissCandidate {
  rawName: string;
  cohort: TeamCategory;
  matchCount: number;
  score: number;
}

export interface TeamHistoryMissDiagnosis {
  teamName: string;
  targetCohort: TeamCategory;
  sameCohortDepth: number;
  /** Same compact/canonical name exists under a different cohort (e.g.
   * the fixture's competition text classifies it senior while its
   * history is bucketed youth, or vice versa). The cohort guard is
   * working as designed — count these, never merge them. */
  cohortMismatches: TeamHistoryMissCandidate[];
  /** A variant name that scores > 0 once the cohort guard is ignored —
   * history the normal lookup missed only because of the cohort split. */
  nameVariantMisses: TeamHistoryMissCandidate[];
}

/**
 * Fix 8 (skipped matches) — diagnostic only. For a team whose
 * same-cohort history lookup returns 0, checks whether history exists
 * under a different cohort or a variant name. Uses the same bucket keys
 * as getTeamHistoricalMatches, scoring candidates with the cohort
 * overridden to the target's cohort (scoreTeamProfiles itself returns 0
 * across categories, so the override is what makes the comparison
 * possible). Never broadens matching: callers must only count/log the
 * result, never feed it back into depth.
 */
export function diagnoseTeamHistoryMiss<
  T extends { homeTeam: string; awayTeam: string; div?: string; leagueName?: string; stage?: string }
>(
  teamName: string,
  allMatches: T[],
  competitionContext?: CompetitionContext | string | null
): TeamHistoryMissDiagnosis | null {
  if (!teamName || !allMatches || allMatches.length === 0) return null;
  const sameCohortDepth = getTeamHistoricalMatches(teamName, allMatches, competitionContext).length;
  const targetCohort = resolveTeamCohort(teamName, competitionContext);
  const baseTargetProfile = getTeamProfile(teamName);
  if (!baseTargetProfile) return null;
  const targetProfile: TeamProfile =
    baseTargetProfile.category === targetCohort
      ? baseTargetProfile
      : { ...baseTargetProfile, category: targetCohort };

  const index = getOrBuildTeamUniverseIndex(allMatches);
  const candidates = new Set<TeamIndexEntry<T>>();
  const collectFrom = (cb: TeamCohortBucket<T>) => {
    const collect = (arr?: TeamIndexEntry<T>[]) => {
      if (!arr) return;
      for (let i = 0; i < arr.length; i++) candidates.add(arr[i]);
    };
    collect(cb.byCompact.get(targetProfile.compact));
    if (targetProfile.canonicalCompact) collect(cb.byCanonicalCompact.get(targetProfile.canonicalCompact));
    if (targetProfile.coreCompact) collect(cb.byCoreCompact.get(targetProfile.coreCompact));
    for (let i = 0; i < targetProfile.canonicalTokens.length; i++) {
      collect(cb.byToken.get(targetProfile.canonicalTokens[i]));
    }
    if (targetProfile.compact.length >= 5) {
      collect(cb.byGram5.get(targetProfile.compact.slice(0, 5)));
      const maxStart = targetProfile.compact.length - 5;
      for (let g = 0; g <= maxStart; g++) {
        collect(cb.byHead5.get(targetProfile.compact.slice(g, g + 5)));
      }
    }
  };

  for (const [cohort, cb] of index.byCohort) {
    if (cohort === targetCohort) continue;
    collectFrom(cb);
  }

  const cohortMismatches: TeamHistoryMissCandidate[] = [];
  const nameVariantMisses: TeamHistoryMissCandidate[] = [];
  for (const item of candidates) {
    // Score ignoring the cohort split: the candidate's own cohort is
    // replaced by the target's so scoreTeamProfiles can compare names.
    const crossProfile: TeamProfile =
      item.profile.category === targetCohort ? item.profile : { ...item.profile, category: targetCohort };
    const score = scoreTeamProfiles(targetProfile, crossProfile);
    if (score <= 0) continue;
    const cand: TeamHistoryMissCandidate = {
      rawName: item.rawName,
      cohort: item.profile.category,
      matchCount: item.matches.length,
      score,
    };
    const sameName =
      item.profile.compact === targetProfile.compact ||
      (Boolean(item.profile.canonicalCompact) && item.profile.canonicalCompact === targetProfile.canonicalCompact);
    if (sameName) cohortMismatches.push(cand);
    else nameVariantMisses.push(cand);
  }
  const byCount = (a: TeamHistoryMissCandidate, b: TeamHistoryMissCandidate) =>
    b.matchCount - a.matchCount || b.score - a.score;
  cohortMismatches.sort(byCount);
  nameVariantMisses.sort(byCount);
  return {
    teamName,
    targetCohort,
    sameCohortDepth,
    cohortMismatches: cohortMismatches.slice(0, 3),
    nameVariantMisses: nameVariantMisses.slice(0, 3),
  };
}

/**
 * Fast WeakMap-indexed team historical match lookup with strict cohort isolation
 * (Senior vs Women vs U17/U19/U21/U23 Youth vs Reserve B/II/Atletic/Castilla vs Small-Sided).
 */
export function getTeamHistoricalMatches<
  T extends { homeTeam: string; awayTeam: string; div?: string; leagueName?: string; stage?: string }
>(
  teamName: string,
  allMatches: T[],
  competitionContext?: CompetitionContext | string | null
): T[] {
  if (!teamName || !allMatches || allMatches.length === 0) return [];

  const index = getOrBuildTeamUniverseIndex(allMatches);

  const targetCohort = resolveTeamCohort(teamName, competitionContext);
  const cacheKey = `${targetCohort}::${teamName}`;
  const cached = index.resultCache.get(cacheKey);
  if (cached) return cached;

  const cb = index.byCohort.get(targetCohort);
  if (!cb) {
    if (index.resultCache.size >= 10000) index.resultCache.clear();
    index.resultCache.set(cacheKey, []);
    return [];
  }

  const baseTargetProfile = getTeamProfile(teamName);
  if (!baseTargetProfile) return [];
  const targetProfile: TeamProfile =
    baseTargetProfile.category === targetCohort
      ? baseTargetProfile
      : { ...baseTargetProfile, category: targetCohort };

  const candidates = new Set<TeamIndexEntry<T>>();
  const collect = (arr?: TeamIndexEntry<T>[]) => {
    if (!arr) return;
    for (let i = 0; i < arr.length; i++) {
      candidates.add(arr[i]);
    }
  };

  collect(cb.byCompact.get(targetProfile.compact));
  if (targetProfile.canonicalCompact) collect(cb.byCanonicalCompact.get(targetProfile.canonicalCompact));
  if (targetProfile.coreCompact) collect(cb.byCoreCompact.get(targetProfile.coreCompact));
  for (let i = 0; i < targetProfile.canonicalTokens.length; i++) {
    collect(cb.byToken.get(targetProfile.canonicalTokens[i]));
  }
  if (targetProfile.compact.length >= 5) {
    collect(cb.byGram5.get(targetProfile.compact.slice(0, 5)));
    const maxStart = targetProfile.compact.length - 5;
    for (let g = 0; g <= maxStart; g++) {
      collect(cb.byHead5.get(targetProfile.compact.slice(g, g + 5)));
    }
  }

  let result: T[];
  if (candidates.size === 0) {
    result = [];
  } else {
    const matchedItems: TeamIndexEntry<T>[] = [];
    for (const item of candidates) {
      if (scoreTeamProfiles(targetProfile, item.profile) > 0) {
        matchedItems.push(item);
      }
    }
    if (matchedItems.length === 0) {
      result = [];
    } else if (matchedItems.length === 1) {
      result = matchedItems[0].matches;
    } else {
      const matchedSet = new Set<T>();
      for (let i = 0; i < matchedItems.length; i++) {
        const list = matchedItems[i].matches;
        for (let j = 0; j < list.length; j++) {
          matchedSet.add(list[j]);
        }
      }
      result = Array.from(matchedSet);
    }
  }

  if (index.resultCache.size >= 10000) {
    index.resultCache.clear();
  }
  index.resultCache.set(cacheKey, result);
  return result;
}

/**
 * Resolves how a past H2H match aligns with the current fixture's (fixtureHome, fixtureAway) pair.
 * Returns { matched: false } if both teams aren't involved, otherwise indicates whether fixtureHome played HOME in the past match.
 */
export function resolveFixtureAlignment(
  fixtureHome?: string,
  fixtureAway?: string,
  matchHome?: string,
  matchAway?: string
): { matched: boolean; isHomeFixture: boolean } {
  const hVsH = teamMatchScore(fixtureHome, matchHome);
  const aVsA = teamMatchScore(fixtureAway, matchAway);
  const hVsA = teamMatchScore(fixtureHome, matchAway);
  const aVsH = teamMatchScore(fixtureAway, matchHome);

  const directValid = hVsH > 0 && aVsA > 0;
  const swappedValid = hVsA > 0 && aVsH > 0;

  if (!directValid && !swappedValid) {
    return { matched: false, isHomeFixture: hVsH >= hVsA };
  }

  const directScore = directValid ? hVsH + aVsA : -1;
  const swappedScore = swappedValid ? hVsA + aVsH : -1;

  return {
    matched: true,
    isHomeFixture: directScore >= swappedScore,
  };
}

/**
 * Parse Flashscore delimiter format:
 * Sections begin with ~
 * Within each section, pairs are separated by ¬
 * Keys and values are separated by ÷
 */
export function parseFeedText(feedText: string): ScrapedRawMatch[] {
  const matches: ScrapedRawMatch[] = [];
  const sections = feedText.split('~');

  let currentTournament = 'Football Competition';
  let currentCountry = 'International';
  let currentLeagueUrl = '';
  let currentTournamentId = '';
  let currentTournamentStageId = '';
  let currentTournamentTemplateId = '';

  for (const section of sections) {
    if (!section) continue;

    if (section.startsWith('ZA÷')) {
      // Tournament header section — reset previous header metadata to prevent bleed across groups
      currentTournament = 'Football Competition';
      currentCountry = 'International';
      currentLeagueUrl = '';
      currentTournamentId = '';
      currentTournamentStageId = '';
      currentTournamentTemplateId = '';
      const parts = section.split('¬');
      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx <= 0) continue;
        const key = p.slice(0, sepIdx);
        const val = p.slice(sepIdx + 1);
        if (key === 'ZA' && val) currentTournament = val.trim();
        if (key === 'ZY' && val) currentCountry = val.trim();
        if (key === 'ZL' && val) currentLeagueUrl = val.trim();
        if (key === 'ZE' && val) currentTournamentId = val.trim();
        if (key === 'ZC' && val) currentTournamentStageId = val.trim();
        if (key === 'ZEE' && val) currentTournamentTemplateId = val.trim();
      }
    } else if (section.startsWith('AA÷')) {
      // Match item
      const parts = section.split('¬');
      const matchData: any = {
        tournament: currentTournament,
        country: currentCountry,
        leagueUrl: currentLeagueUrl || undefined,
        tournamentId: currentTournamentId || undefined,
        tournamentStageId: currentTournamentStageId || undefined,
        tournamentTemplateId: currentTournamentTemplateId || undefined,
        statistics: [],
      };

      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx <= 0) continue;
        const key = p.slice(0, sepIdx);
        const val = p.slice(sepIdx + 1);
        if (val === undefined) continue;

        switch (key) {
          case 'AA':
            matchData.matchId = val;
            break;
          case 'AD': {
            const parsedTs = parseInt(val, 10);
            if (Number.isFinite(parsedTs) && parsedTs > 0) matchData.timestamp = parsedTs;
            break;
          }
          case 'AE':
            matchData.homeTeam = val;
            break;
          case 'AF':
            matchData.awayTeam = val;
            break;
          case 'AG': {
            const parsedHg = parseInt(val, 10);
            if (Number.isFinite(parsedHg) && parsedHg >= 0) matchData.homeScore = parsedHg;
            break;
          }
          case 'AH': {
            const parsedAg = parseInt(val, 10);
            if (Number.isFinite(parsedAg) && parsedAg >= 0) matchData.awayScore = parsedAg;
            break;
          }
          case 'BC': {
            const parsedHth = parseInt(val, 10);
            if (Number.isFinite(parsedHth) && parsedHth >= 0) matchData.homeHtScore = parsedHth;
            break;
          }
          case 'BD': {
            const parsedHta = parseInt(val, 10);
            if (Number.isFinite(parsedHta) && parsedHta >= 0) matchData.awayHtScore = parsedHta;
            break;
          }
          case 'AB':
            matchData.statusCode = val;
            break;
          case 'AC':
            matchData.periodCode = val;
            break;
          case 'JA':
            matchData.homeParticipantId = val;
            break;
          case 'JB':
            matchData.awayParticipantId = val;
            break;
          case 'OA':
            matchData.homeBadge = val;
            break;
          case 'OB':
            matchData.awayBadge = val;
            break;
          // Parse stats (e.g. SI: Category, SJ: Home Val, SK: Away Val)
          case 'SI':
            matchData.statistics.push({ category: val });
            break;
          case 'SJ':
            if (matchData.statistics.length > 0) {
              matchData.statistics[matchData.statistics.length - 1].homeValue = val;
            }
            break;
          case 'SK':
            if (matchData.statistics.length > 0) {
              matchData.statistics[matchData.statistics.length - 1].awayValue = val;
            }
            break;
          case 'DE': {
            const matchMinute = val.split('+')[0];
            const parsedMin = parseInt(matchMinute, 10);
            if (Number.isFinite(parsedMin) && parsedMin >= 0) matchData.minute = parsedMin;
            break;
          }
          // Support for direct statistic keys from Flashscore feeds
          case 'SF':
            matchData.statistics.push({ category: 'Possession', homeValue: val });
            break;
          case 'SG':
            if (matchData.statistics.length > 0 && matchData.statistics[matchData.statistics.length - 1].category === 'Possession') {
              matchData.statistics[matchData.statistics.length - 1].awayValue = val;
            } else {
              matchData.statistics.push({ category: 'Shots', homeValue: val });
            }
            break;
          case 'SH':
            if (matchData.statistics.length > 0 && matchData.statistics[matchData.statistics.length - 1].category === 'Shots') {
              matchData.statistics[matchData.statistics.length - 1].awayValue = val;
            } else {
              matchData.statistics.push({ category: 'Shots on Goal', homeValue: val });
            }
            break;
        }
      }

      if (
        matchData.matchId &&
        matchData.homeTeam &&
        matchData.awayTeam &&
        !isExcludedLeague(
          undefined,
          matchData.tournament,
          matchData.country,
          matchData.leagueUrl,
          matchData.tournament,
          matchData.homeTeam,
          matchData.awayTeam
        )
      ) {
        matches.push(matchData as ScrapedRawMatch);
      }
    }
  }

  return matches;
}

/**
 * Parses Flashscore `df_hh_1_<id>` H2H & recent matches feed.
 * Flashscore df_hh_1_ conventions (verified against live payloads):
 * - KA÷Overall is the complete tab; subsequent KA÷ tabs (<Team> - Home, <Team> - Away) duplicate H2H subsets.
 * - KJ = Home Team (prefixed with '*' if winner), KK = Away Team (prefixed with '*' if winner)
 * - KU = Home Goals (or AG, or left side of KL "H:A")
 * - KT = Away Goals (or AH, or right side of KL "H:A")
 * - KC = Unix timestamp (seconds), KP or AA = match ID, AC or AB = status code
 */
export function parseHeadToHeadFeedText(
  feedText: string,
  matchId: string,
  fixtureHomeTeam?: string,
  fixtureAwayTeam?: string,
  competitionContext?: CompetitionContext | string | null
): HeadToHeadMeasurement | null {
  if (!feedText || (!feedText.includes('KB÷') && !feedText.includes('KC÷'))) {
    return null;
  }

  const cleanId = String(matchId || '')
    .replace(/^fs_hist_/, '')
    .replace(/^fs_/, '')
    .replace(/^hist_/, '')
    .replace(/^scraped_/, '')
    .trim();

  const sections = feedText.split('~');
  let currentSection: 'NONE' | 'HOME_RECENT' | 'AWAY_RECENT' | 'H2H' = 'NONE';
  let foundHomeHeader = false;
  let foundAwayHeader = false;
  let seenOverallTab = false;
  let inOverallTab = true;
  // Track the true header club names from the feed separately from caller hints to avoid section poisoning
  let parsedHomeHeaderClub = '';
  let parsedAwayHeaderClub = '';

  let homeRecentWithTs: Array<{ ts: number; item: TeamFormMatch }> = [];
  let awayRecentWithTs: Array<{ ts: number; item: TeamFormMatch }> = [];
  const h2hWithTs: Array<{
    ts: number;
    key: string;
    goalsForHomeFixture: number;
    goalsForAwayFixture: number;
    record: HeadToHeadMatchRecord;
  }> = [];

  const seenHomeKeys = new Set<string>();
  const seenAwayKeys = new Set<string>();
  const seenH2HKeys = new Set<string>();

  for (const s of sections) {
    if (!s) continue;

    if (s.startsWith('KA÷')) {
      const tabLabel = s.split('¬')[0].slice(3).trim().toLowerCase();
      if (tabLabel === 'overall' || tabLabel === '') {
        seenOverallTab = true;
        inOverallTab = true;
      } else if (seenOverallTab) {
        // Finished parsing the Overall tab; stop before Home/Away subtabs duplicate matches
        break;
      } else {
        inOverallTab = false;
        currentSection = 'NONE';
      }
      continue;
    }

    if (!inOverallTab) continue;

    if (s.startsWith('KB÷Last matches: ')) {
      const rawHeaderClub = s.replace('KB÷Last matches: ', '').split('¬')[0].trim();
      const hasFixtureHints = Boolean(fixtureHomeTeam || fixtureAwayTeam);
      const headerCat = extractTeamCategory(rawHeaderClub);
      const homeCohort = fixtureHomeTeam ? resolveTeamCohort(fixtureHomeTeam, competitionContext) : undefined;
      const awayCohort = fixtureAwayTeam ? resolveTeamCohort(fixtureAwayTeam, competitionContext) : undefined;
      const homeHeaderScore = fixtureHomeTeam ? teamMatchScore(rawHeaderClub, fixtureHomeTeam) : 0;
      const awayHeaderScore = fixtureAwayTeam ? teamMatchScore(rawHeaderClub, fixtureAwayTeam) : 0;

      if (homeHeaderScore > 0 && homeHeaderScore >= awayHeaderScore && !foundHomeHeader) {
        currentSection = 'HOME_RECENT';
        foundHomeHeader = true;
        parsedHomeHeaderClub = rawHeaderClub;
      } else if (awayHeaderScore > 0 && awayHeaderScore > homeHeaderScore && !foundAwayHeader) {
        currentSection = 'AWAY_RECENT';
        foundAwayHeader = true;
        parsedAwayHeaderClub = rawHeaderClub;
      } else if (hasFixtureHints) {
        // Reject mismatched squad categories (e.g. U19/U21/Women/B header on a Senior fixture)
        if (!foundHomeHeader && (!homeCohort || headerCat === homeCohort) && (!awayCohort || headerCat !== awayCohort || homeCohort === awayCohort)) {
          currentSection = 'HOME_RECENT';
          foundHomeHeader = true;
          parsedHomeHeaderClub = rawHeaderClub;
        } else if (!foundAwayHeader && (!awayCohort || headerCat === awayCohort)) {
          currentSection = 'AWAY_RECENT';
          foundAwayHeader = true;
          parsedAwayHeaderClub = rawHeaderClub;
        } else {
          currentSection = 'NONE';
        }
      } else if (!foundHomeHeader) {
        currentSection = 'HOME_RECENT';
        foundHomeHeader = true;
        parsedHomeHeaderClub = rawHeaderClub;
      } else if (!foundAwayHeader) {
        currentSection = 'AWAY_RECENT';
        foundAwayHeader = true;
        parsedAwayHeaderClub = rawHeaderClub;
      } else {
        currentSection = 'NONE';
      }
      continue;
    }

    if (s.includes('KB÷Head-to-head matches')) {
      currentSection = 'H2H';
      continue;
    }

    if (currentSection !== 'NONE' && s.includes('KC÷')) {
      const parts = s.split('¬');
      const d: Record<string, string> = {};
      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx > 0) {
          d[p.slice(0, sepIdx)] = p.slice(sepIdx + 1);
        }
      }

      const matchIdField = (d['KP'] || d['AA'] || '').trim();
      if (cleanId && matchIdField && matchIdField === cleanId) {
        continue;
      }

      const statusCode = (d['AB'] || d['AC'] || '').trim();
      // Skip scheduled / live / cancelled / postponed codes if explicitly marked non-finished
      if (['1', '2', '4', '5', '6', '36', '37', '38'].includes(statusCode)) {
        continue;
      }

      const rawHome = (d['KJ'] || '').replace(/^\*/, '').trim();
      const rawAway = (d['KK'] || '').replace(/^\*/, '').trim();
      if (!rawHome || !rawAway) continue;

      // KU is Home Goals, KT is Away Goals (verified against live Flashscore KL "H:A")
      let hG = d['KU'] !== undefined && d['KU'] !== '' ? parseInt(d['KU'], 10) : NaN;
      let aG = d['KT'] !== undefined && d['KT'] !== '' ? parseInt(d['KT'], 10) : NaN;

      if ((isNaN(hG) || isNaN(aG)) && d['KL'] && d['KL'].includes(':')) {
        const [klH, klA] = d['KL'].split(':').map((x) => parseInt(x.trim(), 10));
        if (!isNaN(klH) && !isNaN(klA)) {
          hG = klH;
          aG = klA;
        }
      }

      if (isNaN(hG) || isNaN(aG)) {
        const ag = d['AG'] !== undefined && d['AG'] !== '' ? parseInt(d['AG'], 10) : NaN;
        const ah = d['AH'] !== undefined && d['AH'] !== '' ? parseInt(d['AH'], 10) : NaN;
        if (!isNaN(ag) && !isNaN(ah)) {
          hG = ag;
          aG = ah;
        }
      }

      if (isNaN(hG) || isNaN(aG)) continue;

      const timestamp = parseInt(d['KC'] || '0', 10);
      if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
      const matchDateObj = new Date(timestamp * 1000);
      const dateStr = normalizeDateStr(getStandardDateStr(matchDateObj));
      const competition = d['KF'] || 'League';
      if (isSimulationLeague(undefined, competition, undefined, undefined, undefined, rawHome, rawAway)) {
        continue;
      }
      const dedupKey = matchIdField || `${dateStr}__${rawHome.toLowerCase()}__${rawAway.toLowerCase()}`;

      if (currentSection === 'HOME_RECENT') {
        if (seenHomeKeys.has(dedupKey)) continue;

        const target = parsedHomeHeaderClub || fixtureHomeTeam || '';
        const targetCohort = resolveTeamCohort(fixtureHomeTeam || target, competitionContext);
        const side = resolveTeamSide(target, rawHome, rawAway);
        if (!side) continue;
        const matchedTeam = side === 'HOME' ? rawHome : rawAway;
        if (resolveTeamCohort(matchedTeam, competition) !== targetCohort) continue;
        seenHomeKeys.add(dedupKey);

        const isH = side === 'HOME';
        const gf = isH ? hG : aG;
        const ga = isH ? aG : hG;
        const opp = isH ? rawAway : rawHome;
        const res: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf < ga ? 'L' : 'D';

        homeRecentWithTs.push({
          ts: timestamp,
          item: {
            date: dateStr,
            opponent: opp || 'Opponent',
            isHome: isH,
            goalsFor: gf,
            goalsAgainst: ga,
            result: res,
            competition,
          },
        });
      } else if (currentSection === 'AWAY_RECENT') {
        if (seenAwayKeys.has(dedupKey)) continue;

        const target = parsedAwayHeaderClub || fixtureAwayTeam || '';
        const targetCohort = resolveTeamCohort(fixtureAwayTeam || target, competitionContext);
        const side = resolveTeamSide(target, rawHome, rawAway);
        if (!side) continue;
        const matchedTeam = side === 'HOME' ? rawHome : rawAway;
        if (resolveTeamCohort(matchedTeam, competition) !== targetCohort) continue;
        seenAwayKeys.add(dedupKey);

        const isH = side === 'HOME';
        const gf = isH ? hG : aG;
        const ga = isH ? aG : hG;
        const opp = isH ? rawAway : rawHome;
        const res: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf < ga ? 'L' : 'D';

        awayRecentWithTs.push({
          ts: timestamp,
          item: {
            date: dateStr,
            opponent: opp || 'Opponent',
            isHome: isH,
            goalsFor: gf,
            goalsAgainst: ga,
            result: res,
            competition,
          },
        });
      } else if (currentSection === 'H2H') {
        if (seenH2HKeys.has(dedupKey)) continue;

        const hTarget = fixtureHomeTeam || parsedHomeHeaderClub || '';
        const aTarget = fixtureAwayTeam || parsedAwayHeaderClub || '';
        const hCohort = resolveTeamCohort(hTarget, competitionContext);
        const aCohort = resolveTeamCohort(aTarget, competitionContext);
        let isHomeFixture = true;

        if (hTarget && aTarget) {
          const alignment = resolveFixtureAlignment(hTarget, aTarget, rawHome, rawAway);
          if (!alignment.matched) continue;
          isHomeFixture = alignment.isHomeFixture;
          const mHomeTeam = isHomeFixture ? rawHome : rawAway;
          const mAwayTeam = isHomeFixture ? rawAway : rawHome;
          if (
            resolveTeamCohort(mHomeTeam, competition) !== hCohort ||
            resolveTeamCohort(mAwayTeam, competition) !== aCohort
          ) {
            continue;
          }
        } else if (hTarget) {
          const side = resolveTeamSide(hTarget, rawHome, rawAway);
          if (!side) continue;
          const matchedTeam = side === 'HOME' ? rawHome : rawAway;
          if (resolveTeamCohort(matchedTeam, competition) !== hCohort) continue;
          isHomeFixture = side === 'HOME';
        } else {
          continue;
        }

        seenH2HKeys.add(dedupKey);

        const goalsForHomeFixture = isHomeFixture ? hG : aG;
        const goalsForAwayFixture = isHomeFixture ? aG : hG;

        h2hWithTs.push({
          ts: timestamp,
          key: dedupKey,
          goalsForHomeFixture,
          goalsForAwayFixture,
          record: {
            date: dateStr,
            homeTeam: rawHome,
            awayTeam: rawAway,
            score: `${hG}-${aG}`,
            winner: hG > aG ? 'HOME' : aG > hG ? 'AWAY' : 'DRAW',
            competition,
          },
        });
      }
    }
  }

  // Strictly enforce alignment with caller's (fixtureHomeTeam, fixtureAwayTeam) if headers appeared swapped
  if (fixtureHomeTeam && fixtureAwayTeam && (parsedHomeHeaderClub || parsedAwayHeaderClub)) {
    const alignment = resolveFixtureAlignment(
      fixtureHomeTeam,
      fixtureAwayTeam,
      parsedHomeHeaderClub,
      parsedAwayHeaderClub
    );
    if (alignment.matched && !alignment.isHomeFixture) {
      const tempMatches = homeRecentWithTs;
      homeRecentWithTs = awayRecentWithTs;
      awayRecentWithTs = tempMatches;
      const tempClub = parsedHomeHeaderClub;
      parsedHomeHeaderClub = parsedAwayHeaderClub;
      parsedAwayHeaderClub = tempClub;
    }
  }

  // Strictly order newest-first (descending by timestamp/date) so index 0 is always the most recent match
  homeRecentWithTs.sort((a, b) => b.ts - a.ts || b.item.date.localeCompare(a.item.date));
  awayRecentWithTs.sort((a, b) => b.ts - a.ts || b.item.date.localeCompare(a.item.date));
  h2hWithTs.sort((a, b) => b.ts - a.ts || b.record.date.localeCompare(a.record.date));

  const homeRecentMatches = homeRecentWithTs.slice(0, 20).map((x) => x.item);
  const awayRecentMatches = awayRecentWithTs.slice(0, 20).map((x) => x.item);
  const cappedH2H = h2hWithTs.slice(0, 15);

  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let homeGoalsTotal = 0;
  let awayGoalsTotal = 0;
  let weightedWinDiff = 0;
  let weightedGoalDiff = 0;
  let weightTotal = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  for (const item of cappedH2H) {
    homeGoalsTotal += item.goalsForHomeFixture;
    awayGoalsTotal += item.goalsForAwayFixture;
    if (item.goalsForHomeFixture > item.goalsForAwayFixture) homeWins++;
    else if (item.goalsForAwayFixture > item.goalsForHomeFixture) awayWins++;
    else draws++;

    const itemSec = item.ts > 0 ? item.ts : Math.floor((new Date(item.record.date).getTime() || Date.now()) / 1000);
    const ageYears = Math.max(0, (nowSec - itemSec) / (365 * 86400));
    const recencyWeight = Math.exp(-ageYears * 0.45);
    const outcomeDir =
      item.goalsForHomeFixture > item.goalsForAwayFixture ? 1 :
      item.goalsForAwayFixture > item.goalsForHomeFixture ? -1 : 0;
    weightedWinDiff += outcomeDir * recencyWeight;
    weightedGoalDiff += (item.goalsForHomeFixture - item.goalsForAwayFixture) * recencyWeight;
    weightTotal += recencyWeight;
  }

  const matchesCount = homeWins + draws + awayWins;
  if (matchesCount === 0 && homeRecentMatches.length === 0 && awayRecentMatches.length === 0) {
    return null;
  }

  const homeGoalsAvg = matchesCount > 0 ? Number((homeGoalsTotal / matchesCount).toFixed(2)) : 0;
  const awayGoalsAvg = matchesCount > 0 ? Number((awayGoalsTotal / matchesCount).toFixed(2)) : 0;
  const swing = weightTotal > 0 ? (weightedWinDiff / weightTotal) * 0.14 + (weightedGoalDiff / weightTotal) * 0.05 : 0;
  const h2hMultiplierHome = Number(Math.max(0.80, Math.min(1.25, 1.0 + swing)).toFixed(3));
  const h2hMultiplierAway = Number(Math.max(0.80, Math.min(1.25, 1.0 - swing)).toFixed(3));

  const homeClubName = (fixtureHomeTeam && fixtureAwayTeam)
    ? fixtureHomeTeam
    : (parsedHomeHeaderClub || fixtureHomeTeam || '');
  const awayClubName = (fixtureHomeTeam && fixtureAwayTeam)
    ? fixtureAwayTeam
    : (parsedAwayHeaderClub || fixtureAwayTeam || '');

  return {
    parserVersion: H2H_PARSER_VERSION,
    matchesCount,
    homeWins,
    draws,
    awayWins,
    homeGoalsAvg,
    awayGoalsAvg,
    h2hMultiplierHome,
    h2hMultiplierAway,
    recentH2H: cappedH2H.map((x) => x.record),
    homeClub: homeClubName,
    awayClub: awayClubName,
    homeRecentMatches,
    awayRecentMatches,
  };
}

function mapTeamRecentFromHistorical(
  teamName: string,
  matches: HistoricalMatch[],
  competitionContext?: CompetitionContext | string | null
): TeamFormMatch[] {
  if (!teamName || matches.length === 0) return [];
  const targetCohort = resolveTeamCohort(teamName, competitionContext);
  const sorted = matches
    .slice()
    .sort((a, b) => normalizeDateStr(b.matchDate).localeCompare(normalizeDateStr(a.matchDate)));

  const out: TeamFormMatch[] = [];
  for (const m of sorted) {
    if (isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam)) {
      continue;
    }
    const side = resolveTeamSide(teamName, m.homeTeam, m.awayTeam);
    if (!side) continue;
    const matchedTeam = side === 'HOME' ? m.homeTeam : m.awayTeam;
    if (resolveTeamCohort(matchedTeam, { div: m.div, leagueName: m.leagueName }) !== targetCohort) {
      continue;
    }
    const isH = side === 'HOME';
    const gf = isH ? m.fthg : m.ftag;
    const ga = isH ? m.ftag : m.fthg;
    const res: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf < ga ? 'L' : 'D';
    out.push({
      date: normalizeDateStr(m.matchDate),
      opponent: isH ? m.awayTeam : m.homeTeam,
      isHome: isH,
      goalsFor: gf,
      goalsAgainst: ga,
      result: res,
      competition: resolveDisplayCompetitionName(m.div, m.leagueName),
    });
  }
  return out;
}

/**
 * Shared builder that constructs a HeadToHeadMeasurement from local SQLite historical records,
 * eliminating duplicate loops between OnDemandParser and FlashscoreScraperService.
 */
export function buildFallbackH2HFromHistoricalDb(
  homeTeam: string,
  awayTeam: string,
  homeHist: HistoricalMatch[],
  awayHist: HistoricalMatch[],
  directH2H: HistoricalMatch[],
  options?: { computeSwingMultipliers?: boolean; competitionContext?: CompetitionContext | string | null }
): HeadToHeadMeasurement {
  const ctx = options?.competitionContext;
  const homeRecentMatches = mapTeamRecentFromHistorical(homeTeam, homeHist, ctx);
  const awayRecentMatches = mapTeamRecentFromHistorical(awayTeam, awayHist, ctx);
  const homeCohort = resolveTeamCohort(homeTeam, ctx);
  const awayCohort = resolveTeamCohort(awayTeam, ctx);

  const sortedH2H = directH2H
    .filter((m) => {
      if (isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam)) {
        return false;
      }
      const align = resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam);
      if (!align.matched) return false;
      const mHomeTeam = align.isHomeFixture ? m.homeTeam : m.awayTeam;
      const mAwayTeam = align.isHomeFixture ? m.awayTeam : m.homeTeam;
      return (
        resolveTeamCohort(mHomeTeam, { div: m.div, leagueName: m.leagueName }) === homeCohort &&
        resolveTeamCohort(mAwayTeam, { div: m.div, leagueName: m.leagueName }) === awayCohort
      );
    })
    .sort((a, b) => normalizeDateStr(b.matchDate).localeCompare(normalizeDateStr(a.matchDate)))
    .slice(0, 15);

  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let homeGoalsTotal = 0;
  let awayGoalsTotal = 0;

  const recentH2H: HeadToHeadMatchRecord[] = sortedH2H.map((m) => {
    const { isHomeFixture } = resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam);
    const gHome = isHomeFixture ? m.fthg : m.ftag;
    const gAway = isHomeFixture ? m.ftag : m.fthg;
    homeGoalsTotal += gHome;
    awayGoalsTotal += gAway;
    if (gHome > gAway) homeWins++;
    else if (gAway > gHome) awayWins++;
    else draws++;

    return {
      date: normalizeDateStr(m.matchDate),
      homeTeam: m.homeTeam,
      awayTeam: m.awayTeam,
      score: `${m.fthg}-${m.ftag}`,
      winner: m.fthg > m.ftag ? 'HOME' : m.ftag > m.fthg ? 'AWAY' : 'DRAW',
      competition: resolveDisplayCompetitionName(m.div, m.leagueName),
    };
  });

  const matchesCount = homeWins + draws + awayWins;
  const homeGoalsAvg = matchesCount > 0 ? Number((homeGoalsTotal / matchesCount).toFixed(2)) : 0;
  const awayGoalsAvg = matchesCount > 0 ? Number((awayGoalsTotal / matchesCount).toFixed(2)) : 0;

  let h2hMultiplierHome = 1.0;
  let h2hMultiplierAway = 1.0;
  if (options?.computeSwingMultipliers) {
    const netWinDiff = homeWins - awayWins;
    const netGoalDiff = homeGoalsTotal - awayGoalsTotal;
    const swing = matchesCount > 0 ? (netWinDiff * 0.02 + (netGoalDiff / matchesCount) * 0.015) : 0;
    h2hMultiplierHome = Number(Math.max(0.90, Math.min(1.15, 1.0 + swing)).toFixed(3));
    h2hMultiplierAway = Number(Math.max(0.90, Math.min(1.15, 1.0 - swing)).toFixed(3));
  }

  return {
    parserVersion: H2H_PARSER_VERSION,
    matchesCount,
    homeWins,
    draws,
    awayWins,
    homeGoalsAvg,
    awayGoalsAvg,
    h2hMultiplierHome,
    h2hMultiplierAway,
    recentH2H,
    homeClub: homeTeam,
    awayClub: awayTeam,
    homeRecentMatches,
    awayRecentMatches,
  };
}

function isGenericCompetitionLabel(label?: string): boolean {
  const low = String(label || '').trim().toLowerCase();
  return !low || low === 'league' || low === 'flashscore' || low === 'melbet' || low === 'football';
}

function pickPreferredCompetition(a?: string, b?: string): string | undefined {
  if (a && !isGenericCompetitionLabel(a)) return a;
  if (b && !isGenericCompetitionLabel(b)) return b;
  return a || b;
}

function mergeTeamRecentMatches(
  primary: TeamFormMatch[] | undefined,
  secondary: TeamFormMatch[] | undefined,
  maxItems = 20
): TeamFormMatch[] {
  const merged: TeamFormMatch[] = [];
  const seen = new Set<string>();
  const addItem = (item?: TeamFormMatch) => {
    if (!item || !item.opponent) return;
    const normDate = normalizeDateStr(item.date || '');
    const oppKey = normCompactTeam(item.opponent);
    const exactKey = `${normDate}::${item.isHome ? 'H' : 'A'}::${oppKey}::${item.goalsFor}-${item.goalsAgainst}`;
    if (seen.has(exactKey)) {
      const existing = merged.find(
        (m) =>
          (normalizeDateStr(m.date || '') === normDate &&
            m.isHome === item.isHome &&
            normCompactTeam(m.opponent) === oppKey &&
            m.goalsFor === item.goalsFor &&
            m.goalsAgainst === item.goalsAgainst)
      );
      if (existing) {
        existing.competition = pickPreferredCompetition(existing.competition, item.competition);
      }
      return;
    }

    // Also detect team-alias duplicates on the exact same date, venue, and scoreline
    const fuzzyDup = merged.find(
      (m) =>
        normalizeDateStr(m.date || '') === normDate &&
        m.isHome === item.isHome &&
        m.goalsFor === item.goalsFor &&
        m.goalsAgainst === item.goalsAgainst &&
        teamMatchScore(m.opponent, item.opponent) > 0
    );
    if (fuzzyDup) {
      fuzzyDup.competition = pickPreferredCompetition(fuzzyDup.competition, item.competition);
      return;
    }

    seen.add(exactKey);
    merged.push({ ...item, date: normDate || item.date });
  };

  for (const item of primary || []) addItem(item);
  for (const item of secondary || []) addItem(item);

  return merged
    .sort((a, b) => normalizeDateStr(b.date || '').localeCompare(normalizeDateStr(a.date || '')))
    .slice(0, maxItems);
}

/**
 * Merges a primary H2H measurement (e.g., from Flashscore df_hh_1_) with a SQLite historical
 * fallback measurement so both teams retain up to 10-20 recent matches and full direct H2H records.
 */
export function mergeH2HMeasurements(
  primary?: HeadToHeadMeasurement | null,
  secondary?: HeadToHeadMeasurement | null,
  homeTeam?: string,
  awayTeam?: string
): HeadToHeadMeasurement | null {
  if (!primary && !secondary) return null;
  if (!primary) return secondary || null;
  if (!secondary) return primary;

  const homeRecentMatches = mergeTeamRecentMatches(primary.homeRecentMatches, secondary.homeRecentMatches, 20);
  const awayRecentMatches = mergeTeamRecentMatches(primary.awayRecentMatches, secondary.awayRecentMatches, 20);

  const primaryH2H = primary.recentH2H || [];
  const secondaryH2H = secondary.recentH2H || [];
  const h2hMerged: HeadToHeadMatchRecord[] = [];
  const seenH2H = new Set<string>();
  for (const rec of [...primaryH2H, ...secondaryH2H]) {
    if (!rec) continue;
    const normDate = normalizeDateStr(rec.date || '');
    const key = `${normDate}::${normCompactTeam(rec.homeTeam)}::${normCompactTeam(rec.awayTeam)}::${rec.score}`;
    if (seenH2H.has(key)) {
      const existing = h2hMerged.find(
        (r) =>
          normalizeDateStr(r.date || '') === normDate &&
          normCompactTeam(r.homeTeam) === normCompactTeam(rec.homeTeam) &&
          normCompactTeam(r.awayTeam) === normCompactTeam(rec.awayTeam) &&
          r.score === rec.score
      );
      if (existing) {
        existing.competition = pickPreferredCompetition(existing.competition, rec.competition);
      }
      continue;
    }
    const fuzzyH2HDup = h2hMerged.find(
      (r) =>
        normalizeDateStr(r.date || '') === normDate &&
        r.score === rec.score &&
        teamMatchScore(r.homeTeam, rec.homeTeam) > 0 &&
        teamMatchScore(r.awayTeam, rec.awayTeam) > 0
    );
    if (fuzzyH2HDup) {
      fuzzyH2HDup.competition = pickPreferredCompetition(fuzzyH2HDup.competition, rec.competition);
      continue;
    }
    seenH2H.add(key);
    h2hMerged.push({ ...rec, date: normDate || rec.date });
  }
  const recentH2H = h2hMerged
    .sort((a, b) => normalizeDateStr(b.date || '').localeCompare(normalizeDateStr(a.date || '')))
    .slice(0, 15);

  const useSecondaryCounts = (primary.matchesCount || 0) === 0 && recentH2H.length > 0 && (secondary.matchesCount || 0) > 0;
  let homeWins = useSecondaryCounts ? secondary.homeWins : primary.homeWins;
  let draws = useSecondaryCounts ? secondary.draws : primary.draws;
  let awayWins = useSecondaryCounts ? secondary.awayWins : primary.awayWins;
  let homeGoalsAvg = useSecondaryCounts ? secondary.homeGoalsAvg : primary.homeGoalsAvg;
  let awayGoalsAvg = useSecondaryCounts ? secondary.awayGoalsAvg : primary.awayGoalsAvg;
  let matchesCount = useSecondaryCounts ? secondary.matchesCount : primary.matchesCount;

  if (recentH2H.length > (matchesCount || 0) && homeTeam && awayTeam) {
    let hw = 0;
    let d = 0;
    let aw = 0;
    let hg = 0;
    let ag = 0;
    for (const r of recentH2H) {
      const parts = String(r.score || '').split('-').map((x) => parseInt(x.trim(), 10));
      if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) continue;
      const align = resolveFixtureAlignment(homeTeam, awayTeam, r.homeTeam, r.awayTeam);
      if (!align.matched) continue;
      const gfHome = align.isHomeFixture ? parts[0] : parts[1];
      const gfAway = align.isHomeFixture ? parts[1] : parts[0];
      hg += gfHome;
      ag += gfAway;
      if (gfHome > gfAway) hw++;
      else if (gfAway > gfHome) aw++;
      else d++;
    }
    if (hw + d + aw > (matchesCount || 0)) {
      matchesCount = hw + d + aw;
      homeWins = hw;
      draws = d;
      awayWins = aw;
      homeGoalsAvg = Number((hg / matchesCount).toFixed(2));
      awayGoalsAvg = Number((ag / matchesCount).toFixed(2));
    }
  }

  return {
    parserVersion: Math.max(primary.parserVersion || 0, secondary.parserVersion || 0, H2H_PARSER_VERSION),
    matchesCount,
    homeWins,
    draws,
    awayWins,
    homeGoalsAvg,
    awayGoalsAvg,
    h2hMultiplierHome: primary.matchesCount > 0 ? primary.h2hMultiplierHome : secondary.h2hMultiplierHome,
    h2hMultiplierAway: primary.matchesCount > 0 ? primary.h2hMultiplierAway : secondary.h2hMultiplierAway,
    recentH2H,
    homeClub: primary.homeClub || secondary.homeClub || homeTeam,
    awayClub: primary.awayClub || secondary.awayClub || awayTeam,
    homeRecentMatches,
    awayRecentMatches,
  };
}

/**
 * Extracts unique Flashscore tournament metadata (ZA, ZY, ZL, ZE, ZC, ZEE) from a raw f_1_* feed string.
 */
export function extractTournamentMetadataFromFeed(feedText: string): FlashscoreTournamentMeta[] {
  if (!feedText) return [];
  const results: FlashscoreTournamentMeta[] = [];
  const seen = new Set<string>();
  const sections = feedText.split('~');

  for (const section of sections) {
    if (!section || !section.startsWith('ZA÷')) continue;
    const parts = section.split('¬');
    let tournament = '';
    let country = 'International';
    let leagueUrl: string | undefined;
    let tournamentId: string | undefined;
    let tournamentStageId: string | undefined;
    let tournamentTemplateId: string | undefined;

    for (const p of parts) {
      const sepIdx = p.indexOf('÷');
      if (sepIdx <= 0) continue;
      const key = p.slice(0, sepIdx);
      const val = p.slice(sepIdx + 1).trim();
      if (!val) continue;
      if (key === 'ZA') tournament = val;
      else if (key === 'ZY') country = val;
      else if (key === 'ZL') leagueUrl = val;
      else if (key === 'ZE') tournamentId = val;
      else if (key === 'ZC') tournamentStageId = val;
      else if (key === 'ZEE') tournamentTemplateId = val;
    }

    if (!tournament) continue;
    if (isExcludedLeague(undefined, tournament, country, leagueUrl)) continue;
    const key = `${leagueUrl || ''}::${tournamentId || ''}::${tournamentStageId || ''}::${country}::${tournament}`;
    if (seen.has(key)) continue;
    seen.add(key);

    results.push({
      tournament,
      country,
      leagueUrl,
      tournamentId,
      tournamentStageId,
      tournamentTemplateId,
    });
  }

  return results;
}

const FLASHSCORE_STATIC_IMG_BASE = 'https://static.flashscore.com/res/image/data/';

/**
 * Parses Flashscore standings feed (`to_<tournamentId>_<stageId>_1` or `initialFeeds['standings']`)
 * into structured multi-group tables with team crests, GF, GA, zone indicators, and 5-match Form badges.
 */
export function parseFlashscoreStandingsFeed(feedText: string): {
  groups: LeagueStandingGroup[];
  table: LeagueStandingEntry[];
} {
  if (!feedText || (!feedText.includes('TR÷') && !feedText.includes('¬TR÷'))) {
    return { groups: [], table: [] };
  }

  const sections = feedText.split('~');
  const badgeMap = new Map<string, string>();
  const zoneLegendMap = new Map<string, { label: string; color: string }>();

  // First pass: collect IPI->IPU crest mappings and TV zone legends
  for (const section of sections) {
    if (!section) continue;
    if (section.includes('IPI÷') && section.includes('IPU÷')) {
      const parts = section.split('¬');
      let currentIpi = '';
      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx <= 0) continue;
        const k = p.slice(0, sepIdx);
        const v = p.slice(sepIdx + 1).trim();
        if (k === 'IPI') {
          currentIpi = v;
        } else if (k === 'IPU' && currentIpi && v) {
          badgeMap.set(currentIpi, v.startsWith('http') ? v : `${FLASHSCORE_STATIC_IMG_BASE}${v}`);
          currentIpi = '';
        }
      }
    } else if (section.startsWith('TV÷') || section.includes('¬TV÷')) {
      const parts = section.split('¬');
      for (const p of parts) {
        if (!p.startsWith('TV÷')) continue;
        const val = p.slice(3).trim();
        const [zCode, zLabel, zColor] = val.split('|');
        if (zCode) {
          zoneLegendMap.set(zCode.trim(), {
            label: (zLabel || '').trim(),
            color: zColor ? `#${zColor.trim().replace(/^#/, '')}` : '',
          });
        }
      }
    }
  }

  const groups: LeagueStandingGroup[] = [];
  let currentGroupName = 'Standings';
  let currentGroupEntries: LeagueStandingEntry[] = [];
  let currentTeamEntry: LeagueStandingEntry | null = null;

  const flushGroup = () => {
    if (currentGroupEntries.length > 0) {
      currentGroupEntries.sort((a, b) => a.rank - b.rank);
      currentGroupEntries.forEach((e, i) => {
        e.rank = i + 1;
      });
      groups.push({
        name: currentGroupName || 'Standings',
        table: currentGroupEntries,
      });
      currentGroupEntries = [];
    }
  };

  for (const section of sections) {
    if (!section) continue;

    // Group / Conference boundary
    if (section.startsWith('TB÷') || section.startsWith('TZS÷') || (section.includes('¬TB÷') && !section.startsWith('TR÷'))) {
      const parts = section.split('¬');
      let tcVal = '';
      let tzsVal = '';
      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx <= 0) continue;
        const k = p.slice(0, sepIdx);
        const v = p.slice(sepIdx + 1).trim();
        if (k === 'TC' && v) tcVal = v;
        else if (k === 'TZS' && v) tzsVal = v;
      }
      if (tcVal) {
        flushGroup();
        currentGroupName = tcVal;
        currentTeamEntry = null;
      } else if (tzsVal && currentGroupEntries.length === 0 && currentGroupName === 'Standings') {
        // Keep 'Standings' unless multiple explicit sub-tables exist
      }
      continue;
    }

    // Recent match form record following a team row (LMS÷...¬LMU÷w|d|l|upcoming)
    if (section.startsWith('LMS÷')) {
      if (!currentTeamEntry) continue;
      const parts = section.split('¬');
      let lmu = '';
      let isUpcoming = false;
      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx <= 0) continue;
        const k = p.slice(0, sepIdx);
        const v = p.slice(sepIdx + 1).trim();
        if (k === 'LMS' && v === '?') isUpcoming = true;
        else if (k === 'LMU') lmu = v.toLowerCase();
      }
      if (isUpcoming || lmu === 'upcoming' || lmu === '?') continue;
      const mapped = lmu === 'w' ? 'W' : lmu === 'd' ? 'D' : lmu === 'l' ? 'L' : null;
      if (mapped) {
        if (!currentTeamEntry.form) currentTeamEntry.form = [];
        if (currentTeamEntry.form.length < 5) {
          currentTeamEntry.form.push(mapped);
        }
      }
      continue;
    }

    // Standings team row
    if (section.startsWith('TR÷') || section.includes('¬TR÷')) {
      const parts = section.split('¬');
      const data: Record<string, string> = {};
      for (const p of parts) {
        const sepIdx = p.indexOf('÷');
        if (sepIdx <= 0) continue;
        const k = p.slice(0, sepIdx);
        const v = p.slice(sepIdx + 1);
        if (k && v !== undefined) {
          data[k] = v;
        }
      }

      const teamName = (data['TN'] || data['AE'] || data['TI'] || '').trim();
      if (!teamName) continue;

      const rank = parseInt(data['TR'] || data['RK'] || '0', 10);
      const hasTm = data['TM'] !== undefined || data['MP'] !== undefined || data['GP'] !== undefined;
      const played = parseInt(data['TM'] || data['MP'] || data['GP'] || (data['PTS'] || data['PT'] ? data['TP'] : '0') || '0', 10) || 0;
      const won = parseInt(data['TW'] || data['W'] || '0', 10) || 0;
      const drawn = parseInt(data['TDR'] || data['TD'] || data['D'] || '0', 10) || 0;
      const lost = parseInt(data['TL'] || data['L'] || '0', 10) || 0;

      let goalsFor = 0;
      let goalsAgainst = 0;
      if (data['TG'] && data['TG'].includes(':')) {
        const [gf, ga] = data['TG'].split(':');
        goalsFor = parseInt(gf, 10) || 0;
        goalsAgainst = parseInt(ga, 10) || 0;
      } else {
        goalsFor = parseInt(data['GF'] || data['TG'] || '0', 10) || 0;
        goalsAgainst = parseInt(data['GA'] || data['TC'] || '0', 10) || 0;
      }

      const goalDifference =
        data['TPF'] !== undefined && data['TPF'] !== '' && !isNaN(parseInt(data['TPF'], 10))
          ? parseInt(data['TPF'], 10)
          : goalsFor - goalsAgainst;

      const pointsRaw = hasTm
        ? data['TP'] ?? data['PTS'] ?? data['PT'] ?? '0'
        : data['PTS'] ?? data['PT'] ?? data['TP'] ?? '0';
      const points = parseInt(pointsRaw, 10) || 0;

      const teamId = data['TI']?.trim();
      const badge =
        (teamId && badgeMap.get(teamId)) ||
        (data['TB'] ? (data['TB'].startsWith('http') ? data['TB'] : `${FLASHSCORE_STATIC_IMG_BASE}${data['TB']}`) : undefined);

      let form: ('W' | 'D' | 'L')[] | undefined;
      const rawForm = data['FM'] || data['FR'] || '';
      if (rawForm) {
        const parsedForm = rawForm
          .toUpperCase()
          .replace(/[^WDL]/g, '')
          .split('')
          .slice(0, 5) as ('W' | 'D' | 'L')[];
        if (parsedForm.length > 0) form = parsedForm;
      }

      const zoneCode = data['TU']?.trim() || undefined;
      const legend = zoneCode ? zoneLegendMap.get(zoneCode) : undefined;
      const zoneColor = data['TUC']?.trim()
        ? `#${data['TUC'].trim().replace(/^#/, '')}`
        : legend?.color || undefined;
      const zoneLabel = legend?.label || undefined;

      if (played > 0 || points > 0 || rank > 0) {
        const entry: LeagueStandingEntry = {
          rank: rank || currentGroupEntries.length + 1,
          teamId,
          teamName,
          badge,
          played,
          won,
          drawn,
          lost,
          goalsFor,
          goalsAgainst,
          goalDifference,
          points,
          form,
          zoneCode,
          zoneColor,
          zoneLabel,
        };
        currentGroupEntries.push(entry);
        currentTeamEntry = entry;
      }
    }
  }

  flushGroup();

  const flatTable = groups.flatMap((g) => g.table);
  return { groups, table: flatTable };
}

function inferSeasonFromIsoDate(dateStr: string): string {
  if (dateStr && /^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const year = parseInt(dateStr.slice(0, 4), 10);
    const month = parseInt(dateStr.slice(5, 7), 10);
    if (Number.isFinite(year) && Number.isFinite(month)) {
      return month >= 7 ? `${year}/${year + 1}` : `${year - 1}/${year}`;
    }
  }
  return getCurrentSeason();
}

function resolveProjectedCompetition(rawComp?: string): { div: string; leagueName: string } {
  const trimmed = String(rawComp || '').trim();
  if (!trimmed || isGenericCompetitionLabel(trimmed)) {
    return { div: 'FLASHSCORE', leagueName: 'FLASHSCORE' };
  }
  if (trimmed.includes(':')) {
    const idx = trimmed.indexOf(':');
    const ctry = trimmed.slice(0, idx).trim();
    const tour = trimmed.slice(idx + 1).trim();
    if (tour) {
      const mapped = mapTournamentToLeagueCode(tour, ctry);
      return { div: mapped.code, leagueName: mapped.name };
    }
  }
  const mapped = mapTournamentToLeagueCode(trimmed, '');
  if (mapped.code && !mapped.code.startsWith('international_')) {
    return { div: mapped.code, leagueName: mapped.name };
  }
  return { div: trimmed, leagueName: trimmed };
}

export function buildH2HProjectionKey(
  homeTeam: string,
  awayTeam: string,
  matchDate: string,
  competition?: CompetitionContext | string | null
): string {
  const normDate = normalizeDateStr(matchDate);
  return `${resolveTeamCohort(homeTeam, competition)}::${normDate}__${homeTeam.toLowerCase().trim()}__${awayTeam.toLowerCase().trim()}`;
}

export function projectSingleH2HMeasurementToHistorical(
  m: HeadToHeadMeasurement | null | undefined,
  seenKeys: Set<string>,
  target: HistoricalMatch[],
  idCounterRef?: { count: number }
): number {
  if (!m) return 0;
  let added = 0;

  const ingestRecentList = (clubName: string | undefined, items: TeamFormMatch[] | undefined) => {
    const club = String(clubName || '').trim();
    if (!club || !Array.isArray(items) || items.length === 0) return;

    const clubCohort = extractTeamCategory(club);
    for (const item of items) {
      if (!item?.date || !item?.opponent) continue;
      const opp = String(item.opponent).trim();
      if (!opp || opp.toLowerCase() === club.toLowerCase()) continue;

      const gf = Number(item.goalsFor);
      const ga = Number(item.goalsAgainst);
      if (!Number.isFinite(gf) || !Number.isFinite(ga) || gf < 0 || ga < 0) continue;

      const normDate = normalizeDateStr(item.date);
      if (!normDate || normDate.length < 8) continue;

      // Never project a match whose competition tier conflicts with the club's squad category
      if (item.competition && resolveTeamCohort(club, item.competition) !== clubCohort) {
        continue;
      }

      const homeTeam = item.isHome ? club : opp;
      const awayTeam = item.isHome ? opp : club;
      const fthg = item.isHome ? gf : ga;
      const ftag = item.isHome ? ga : gf;

      if (isSimulationLeague(undefined, item.competition, undefined, undefined, undefined, homeTeam, awayTeam)) {
        continue;
      }

      const key = `${resolveTeamCohort(homeTeam, item.competition)}::${normDate}__${homeTeam.toLowerCase()}__${awayTeam.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const { div, leagueName } = resolveProjectedCompetition(item.competition);
      const ftr: 'H' | 'D' | 'A' = fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D';
      const idSlug = `${normDate}_${homeTeam.slice(0, 12)}_${awayTeam.slice(0, 12)}`
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '');
      const seq = idCounterRef ? idCounterRef.count++ : target.length;

      target.push({
        id: `h2h_proj_${idSlug}_${seq}`,
        div,
        leagueName,
        season: inferSeasonFromIsoDate(normDate),
        matchDate: normDate,
        homeTeam,
        awayTeam,
        fthg,
        ftag,
        ftr,
        ...(typeof item.shotsFor === 'number' && typeof item.shotsAgainst === 'number'
          ? {
              hs: item.isHome ? item.shotsFor : item.shotsAgainst,
              asShots: item.isHome ? item.shotsAgainst : item.shotsFor,
            }
          : {}),
        ...(typeof item.shotsOnTargetFor === 'number' && typeof item.shotsOnTargetAgainst === 'number'
          ? {
              hst: item.isHome ? item.shotsOnTargetFor : item.shotsOnTargetAgainst,
              ast: item.isHome ? item.shotsOnTargetAgainst : item.shotsOnTargetFor,
            }
          : {}),
      });
      added++;
    }
  };

  ingestRecentList(m.homeClub, m.homeRecentMatches);
  ingestRecentList(m.awayClub, m.awayRecentMatches);
  return added;
}

/**
 * Projects cached Flashscore df_hh_1_ team recent matches into HistoricalMatch records,
 * deduplicated against existing historical matches so team form depth & league baselines
 * immediately benefit from scraped H2H feeds without duplicate counting.
 */
export function projectH2HMeasurementsToHistorical(
  measurements: Iterable<HeadToHeadMeasurement> | Map<string, HeadToHeadMeasurement>,
  existingMatches?: HistoricalMatch[]
): HistoricalMatch[] {
  const seenKeys = new Set<string>();
  if (existingMatches && existingMatches.length > 0) {
    for (const m of existingMatches) {
      if (!m?.homeTeam || !m?.awayTeam || !m?.matchDate) continue;
      seenKeys.add(buildH2HProjectionKey(m.homeTeam, m.awayTeam, m.matchDate, { div: m.div, leagueName: m.leagueName }));
    }
  }

  const projected: HistoricalMatch[] = [];
  const iter = measurements instanceof Map ? measurements.values() : measurements;
  const counter = { count: 0 };

  for (const m of iter) {
    if (!m) continue;
    projectSingleH2HMeasurementToHistorical(m, seenKeys, projected, counter);
  }

  return projected;
}
