import { GLOBAL_LEAGUES_DATASET } from './globalLeaguesDataset.js';
import { cleanStr, matchesLeague } from './leagueMapper.js';
import { TeamFormMatch } from './types.js';

const OUT_OF_HOME_LEAGUE_PATTERN = new RegExp(
  [
    // Continental club competitions
    '\\b(?:champions\\s+league|europa\\s+league|conference\\s+league|libertadores|sudamericana|recopa|caf\\s+confederation|afc\\s+cup|leagues?\\s+cup|club\\s+world\\s+cup|intercontinental\\s+cup|gulf\\s+club|asean\\s+club|uefa\\s+super)\\b',
    // Domestic & national cups / trophies / shields (never matches "Championship")
    '\\b(?:cup|pokal|copa|coppa|coupe|taca|taça|beker|kubok|kupa|pohar|puchar|cupen|trophy|shield|community\\s+shield|supercup|supercopa|trofeo)\\b',
    // Friendlies
    '\\b(?:friendly|friendlies|exhibition)\\b',
    // International / national-team competitions
    '\\b(?:world\\s+cup|world\\s+championship|nations\\s+league|uefa\\s+euro|european\\s+championship|euro\\s+\\d{4}|afcon|africa\\s+cup|asian\\s+cup|copa\\s+america|gold\\s+cup|concacaf\\s+(?:gold|nations)|qualification|qualifiers|olympic|islamic\\s+solidarity|cecafa|cosafa|saff\\s+championship|aff\\s+championship|arab\\s+cup)\\b',
    // Play-offs / Relegation / Promotion cross-tier rounds
    '\\b(?:play\\s*-?\\s*offs?|relegation|promotion)\\b',
  ].join('|'),
  'i'
);

const DATASET_BY_CLEAN_CODE = new Map<string, string>();
for (const item of GLOBAL_LEAGUES_DATASET) {
  DATASET_BY_CLEAN_CODE.set(item.code.toUpperCase(), item.name);
}

const KNOWN_CODE_LABELS: Record<string, string> = {
  E0: 'Premier League',
  E1: 'EFL Championship',
  E2: 'League One',
  E3: 'League Two',
  SP1: 'La Liga',
  SP2: 'LaLiga 2',
  D1: 'Bundesliga',
  D2: '2. Bundesliga',
  D3: '3. Liga',
  I1: 'Serie A',
  I2: 'Serie B',
  F1: 'Ligue 1',
  F2: 'Ligue 2',
  N1: 'Eredivisie',
  P1: 'Primeira Liga',
  PO1: 'Primeira Liga',
  NL1: 'Eredivisie',
  BE1: 'Jupiler Pro League',
  BEL2: 'Challenger Pro League',
  SCO1: 'Scottish Premiership',
  SC0: 'Scottish Premiership',
  SC2: 'Scottish Championship',
  TUR1: 'Süper Lig',
  A1: 'Austrian Bundesliga',
  SE1: 'Allsvenskan',
  UCL: 'Champions League',
  UEL: 'Europa League',
  UECL: 'Conference League',
  UCOL: 'Conference League',
};

const STAGE_SUFFIX_PATTERN =
  /\s*[-–:]\s*(?:league\s+phase|group\s+stage|knockout|play\s*-?\s*offs?|qualification|qualifiers|quarter-?finals?|semi-?finals?|final|round\s+of\s+\d+|round\s+\d+)\s*$/i;

export function stripCountryPrefix(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0 && colonIdx < 32) {
    const after = s.slice(colonIdx + 1).trim();
    if (after) return after;
  }
  return s;
}

export function formatCompetitionLabel(raw?: string | null): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';

  const upper = trimmed.toUpperCase();
  if (KNOWN_CODE_LABELS[upper]) {
    return KNOWN_CODE_LABELS[upper];
  }
  if (DATASET_BY_CLEAN_CODE.has(upper)) {
    return DATASET_BY_CLEAN_CODE.get(upper)!;
  }

  const withoutCountry = stripCountryPrefix(trimmed);
  // Convert snake_case slugs (e.g. albania_abissnet_superiore) into readable Title Case
  if (!withoutCountry.includes(' ') && withoutCountry.includes('_')) {
    return withoutCountry
      .split('_')
      .filter(Boolean)
      .map((part) => {
        if (/^\d+$/.test(part)) return part;
        if (part.length <= 3 && /^(afc|caf|uefa|u\d+|fc)$/i.test(part)) return part.toUpperCase();
        return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
      })
      .join(' ');
  }

  return withoutCountry;
}

function normalizeComparisonBase(raw?: string | null): string {
  const label = formatCompetitionLabel(raw);
  if (!label) return '';
  const strippedStage = label.replace(STAGE_SUFFIX_PATTERN, '').trim();
  return cleanStr(strippedStage || label);
}

export function areSameCompetition(compA?: string | null, compB?: string | null): boolean {
  if (!compA || !compB) return false;
  const normA = normalizeComparisonBase(compA);
  const normB = normalizeComparisonBase(compB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const shortA = cleanStr(stripCountryPrefix(compA).replace(STAGE_SUFFIX_PATTERN, ''));
  const shortB = cleanStr(stripCountryPrefix(compB).replace(STAGE_SUFFIX_PATTERN, ''));
  if (shortA && shortB && shortA === shortB) return true;

  return matchesLeague(compA, stripCountryPrefix(compA), compB);
}

export function isOutOfHomeLeagueCompetition(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null,
  leagueUrl?: string | null
): boolean {
  const combined = [league, leagueName, stage, leagueUrl]
    .filter(Boolean)
    .map((v) => String(v).replace(/[_-]+/g, ' '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!combined) return false;
  return OUT_OF_HOME_LEAGUE_PATTERN.test(combined);
}

export interface SeparateTeamFormSummary {
  kind: 'HOME_LEAGUE' | 'COMPETITION';
  title: string;
  competitionName: string;
  matches: TeamFormMatch[];
  recentForm: ('W' | 'D' | 'L')[];
  goalsScored: number;
  goalsConceded: number;
}

export interface FixtureCompetitionFormBreakdown {
  isOutOfHomeLeague: boolean;
  fixtureCompetitionLabel: string;
  homeSeparateForm: SeparateTeamFormSummary | null;
  awaySeparateForm: SeparateTeamFormSummary | null;
}

function buildFormSummary(
  kind: 'HOME_LEAGUE' | 'COMPETITION',
  title: string,
  competitionName: string,
  matches: TeamFormMatch[]
): SeparateTeamFormSummary {
  return {
    kind,
    title,
    competitionName,
    matches,
    recentForm: matches.map((m) => m.result),
    goalsScored: matches.reduce((sum, m) => sum + (m.goalsFor || 0), 0),
    goalsConceded: matches.reduce((sum, m) => sum + (m.goalsAgainst || 0), 0),
  };
}

function resolveSideHomeLeaguePool(
  recentMatches: TeamFormMatch[],
  fixtureCompRaw: string
): {
  homeLeagueName: string;
  homeLeagueMatches: TeamFormMatch[];
  currentCompetitionMatches: TeamFormMatch[];
} {
  const domesticBuckets = new Map<
    string,
    { label: string; matches: TeamFormMatch[]; latestIdx: number }
  >();
  const currentCompetitionMatches: TeamFormMatch[] = [];

  for (let i = 0; i < recentMatches.length; i++) {
    const m = recentMatches[i];
    const comp = String(m.competition || '').trim();
    if (!comp || comp.toLowerCase() === 'league') continue;

    if (fixtureCompRaw && areSameCompetition(comp, fixtureCompRaw)) {
      currentCompetitionMatches.push(m);
    }

    if (isOutOfHomeLeagueCompetition(undefined, comp)) {
      continue;
    }

    const key = normalizeComparisonBase(comp);
    if (!key) continue;

    const existing = domesticBuckets.get(key);
    if (existing) {
      existing.matches.push(m);
    } else {
      domesticBuckets.set(key, {
        label: formatCompetitionLabel(comp) || comp,
        matches: [m],
        latestIdx: i,
      });
    }
  }

  let bestBucket: { label: string; matches: TeamFormMatch[]; latestIdx: number } | null = null;
  for (const bucket of domesticBuckets.values()) {
    if (
      !bestBucket ||
      bucket.matches.length > bestBucket.matches.length ||
      (bucket.matches.length === bestBucket.matches.length && bucket.latestIdx < bestBucket.latestIdx)
    ) {
      bestBucket = bucket;
    }
  }

  return {
    homeLeagueName: bestBucket?.label || '',
    homeLeagueMatches: bestBucket?.matches || [],
    currentCompetitionMatches,
  };
}

/**
 * Determines whether the two playing teams are meeting outside their domestic home league
 * (e.g., Champions League, Europa League, Domestic Cup, Friendly, International) and builds
 * a separate competition/home-league recent match breakdown for both sides.
 */
export function resolveFixtureCompetitionFormBreakdown(
  fixture: {
    league?: string | null;
    leagueName?: string | null;
    stage?: string | null;
    leagueUrl?: string | null;
  },
  homeRecentMatches: TeamFormMatch[],
  awayRecentMatches: TeamFormMatch[]
): FixtureCompetitionFormBreakdown {
  const fixtureCompRaw = String(fixture.leagueName || fixture.stage || fixture.league || '').trim();
  const fixtureCompetitionLabel = formatCompetitionLabel(fixtureCompRaw) || fixtureCompRaw || 'Competition';
  const patternOutOfHomeLeague = isOutOfHomeLeagueCompetition(
    fixture.league,
    fixture.leagueName,
    fixture.stage,
    fixture.leagueUrl
  );

  const homePool = resolveSideHomeLeaguePool(homeRecentMatches, fixtureCompRaw);
  const awayPool = resolveSideHomeLeaguePool(awayRecentMatches, fixtureCompRaw);

  const homeHasDifferentHomeLeague =
    homePool.homeLeagueMatches.length >= 2 &&
    !areSameCompetition(homePool.homeLeagueName, fixtureCompRaw);
  const awayHasDifferentHomeLeague =
    awayPool.homeLeagueMatches.length >= 2 &&
    !areSameCompetition(awayPool.homeLeagueName, fixtureCompRaw);

  const isOutOfHomeLeague =
    patternOutOfHomeLeague || homeHasDifferentHomeLeague || awayHasDifferentHomeLeague;

  if (!isOutOfHomeLeague) {
    return {
      isOutOfHomeLeague: false,
      fixtureCompetitionLabel,
      homeSeparateForm: null,
      awaySeparateForm: null,
    };
  }

  const pickSeparateSummary = (
    pool: ReturnType<typeof resolveSideHomeLeaguePool>,
    allSideMatches: TeamFormMatch[]
  ): SeparateTeamFormSummary | null => {
    if (pool.homeLeagueMatches.length > 0 && !areSameCompetition(pool.homeLeagueName, fixtureCompRaw)) {
      return buildFormSummary(
        'HOME_LEAGUE',
        'Home League Form',
        pool.homeLeagueName,
        pool.homeLeagueMatches
      );
    }
    if (
      pool.currentCompetitionMatches.length > 0 &&
      pool.currentCompetitionMatches.length < allSideMatches.length
    ) {
      return buildFormSummary(
        'COMPETITION',
        'Competition Form',
        fixtureCompetitionLabel,
        pool.currentCompetitionMatches
      );
    }
    return null;
  };

  return {
    isOutOfHomeLeague: true,
    fixtureCompetitionLabel,
    homeSeparateForm: pickSeparateSummary(homePool, homeRecentMatches),
    awaySeparateForm: pickSeparateSummary(awayPool, awayRecentMatches),
  };
}
