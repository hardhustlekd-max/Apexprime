import {
  HeadToHeadMatchRecord,
  HeadToHeadMeasurement,
  HistoricalMatch,
  LeagueStandingEntry,
  LeagueStandingGroup,
  TeamFormMatch,
} from './types.js';
import { getCurrentSeason, getStandardDateStr, normalizeDateStr } from './dateUtils.js';
import { isExcludedLeague, isSimulationLeague, mapTournamentToLeagueCode, resolveDisplayCompetitionName } from './leagueMapper.js';

export const H2H_PARSER_VERSION = 3;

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

const TEAM_AFFIX_REGEX = /\b(fc|cf|sc|ac|fk|sk|sv|vfb|fsv|rb|bsc|tsg|vfl|spvgg|as|ss|us|cd|ud|sd|rc|ca|cp|afc|cs|cdu|univ|de|da|do|del|la|le|al|el|of|the|palloseura|04|05|96|1899|1904|1905)\b/gi;
const COUNTRY_PAREN_REGEX = /\(\s*(?!(?:w|women|u\d{2}|b|ii)\b)[a-z]{3,}\s*\)/gi;

export type TeamCategory = 'SENIOR' | 'WOMEN' | `YOUTH_${string}` | `RESERVE_${string}`;

/**
 * Extracts squad category so Senior teams never match U17-U23 Youth, Women (W), or Reserve (B/II) teams.
 */
export function extractTeamCategory(name?: string): TeamCategory {
  if (!name) return 'SENIOR';
  const raw = String(name).trim();
  if (!raw) return 'SENIOR';

  // Keep parenthesized category markers like (W) or (U19), strip country codes like (Cze)/(Bel)
  const withoutCountry = raw.replace(COUNTRY_PAREN_REGEX, ' ');
  const spaced = normSpacedTeam(withoutCountry);

  // Youth markers: U15..U23 or Jong
  const youthMatch = spaced.match(/\bu\s*(1[5-9]|2[0-3])\b/);
  if (youthMatch) {
    return `YOUTH_${youthMatch[1]}`;
  }
  if (/\bjong\b/.test(spaced)) {
    return 'YOUTH_JONG';
  }

  // Women markers: "Women", trailing standalone "W", or "(W)"
  if (/\bwomen\b/.test(spaced) || /\(\s*w\s*\)/i.test(raw) || /(?:^|\s)w$/.test(spaced)) {
    return 'WOMEN';
  }

  // Reserve markers: trailing standalone "B" or "II" (or "(B)"/"(II)") on multi-word club names
  const tokens = spaced.split(' ').filter(Boolean);
  if (tokens.length >= 2) {
    const lastToken = tokens[tokens.length - 1];
    if (lastToken === 'b' || lastToken === 'ii') {
      return `RESERVE_${lastToken.toUpperCase()}`;
    }
  }
  if (/\(\s*(b|ii)\s*\)/i.test(raw)) {
    return `RESERVE_${raw.match(/\(\s*(b|ii)\s*\)/i)![1].toUpperCase()}`;
  }

  return 'SENIOR';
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
    .replace(/\bparis\s+sg\b/g, 'paris saint germain');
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
}

const teamProfileCache = new Map<string, TeamProfile>();

function getTeamProfile(name?: string): TeamProfile | null {
  if (!name) return null;
  const cached = teamProfileCache.get(name);
  if (cached) return cached;

  const raw = String(name).trim();
  if (!raw) return null;

  const compact = normCompactTeam(raw);
  if (!compact) return null;

  const category = extractTeamCategory(raw);
  const spaced = normSpacedTeam(raw);
  const coreCompact = normCoreTeam(raw).replace(/\s+/g, '');
  const tokens = spaced.split(' ').filter(Boolean);
  const canonicalTokens = tokens.map((t) => COMMON_TEAM_TOKEN_SYNONYMS[t] || t);
  const canonicalCompact = canonicalTokens.join('');
  const profile: TeamProfile = {
    category,
    compact,
    canonicalCompact,
    coreCompact,
    spaced,
    padded: ` ${spaced} `,
    tokens,
    canonicalTokens,
  };

  if (teamProfileCache.size > 15000) {
    teamProfileCache.clear();
  }
  teamProfileCache.set(name, profile);
  return profile;
}

function scoreTeamProfiles(pTarget: TeamProfile, pCand: TeamProfile): number {
  if (pTarget.category !== pCand.category) return 0;
  if (pTarget.compact === pCand.compact) return 1000;
  if (pTarget.canonicalCompact && pCand.canonicalCompact && pTarget.canonicalCompact === pCand.canonicalCompact) return 950;
  if (pTarget.coreCompact && pCand.coreCompact && pTarget.coreCompact === pCand.coreCompact) return 800;

  if (pTarget.padded.includes(pCand.padded) && pCand.compact.length >= 3) {
    return 400 + Math.round((pCand.compact.length / pTarget.compact.length) * 100);
  }
  if (pCand.padded.includes(pTarget.padded) && pTarget.compact.length >= 3) {
    return 400 + Math.round((pTarget.compact.length / pCand.compact.length) * 100);
  }

  const minLen = Math.min(pTarget.compact.length, pCand.compact.length);
  const maxLen = Math.max(pTarget.compact.length, pCand.compact.length);
  if (
    minLen >= 5 &&
    maxLen > 0 &&
    minLen / maxLen >= 0.65 &&
    (pTarget.compact.includes(pCand.compact) || pCand.compact.includes(pTarget.compact))
  ) {
    return 100 + Math.round((minLen / maxLen) * 100);
  }

  const setTarget = new Set(pTarget.canonicalTokens.filter((t) => t.length >= 2));
  const setCand = new Set(pCand.canonicalTokens.filter((t) => t.length >= 2));
  let sharedCount = 0;
  for (const t of setTarget) {
    if (setCand.has(t)) {
      sharedCount++;
    }
  }
  const minTokens = Math.min(setTarget.size, setCand.size);
  if (sharedCount > 0 && sharedCount === minTokens && minTokens > 0) {
    return 300 + sharedCount * 50;
  }
  if (sharedCount >= 2) {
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

interface TeamUniverseIndex<T> {
  uniqueTeams: Array<{ rawName: string; profile: TeamProfile; matches: T[] }>;
  resultCache: Map<string, T[]>;
}

const teamUniverseIndexCache = new WeakMap<object, TeamUniverseIndex<any>>();

/**
 * Fast WeakMap-indexed team historical match lookup.
 * Produces the exact same set of matches as scanning allMatches with resolveTeamSide() !== null,
 * but runs ~500x faster on batch prediction workloads.
 */
export function getTeamHistoricalMatches<T extends { homeTeam: string; awayTeam: string }>(
  teamName: string,
  allMatches: T[]
): T[] {
  if (!teamName || !allMatches || allMatches.length === 0) return [];

  let index = teamUniverseIndexCache.get(allMatches) as TeamUniverseIndex<T> | undefined;
  if (!index) {
    const byRaw = new Map<string, { rawName: string; profile: TeamProfile; matches: T[] }>();
    const addMatchForTeam = (raw: string, match: T) => {
      if (!raw) return;
      let entry = byRaw.get(raw);
      if (!entry) {
        const profile = getTeamProfile(raw);
        if (!profile) return;
        entry = { rawName: raw, profile, matches: [] };
        byRaw.set(raw, entry);
      }
      const list = entry.matches;
      if (list[list.length - 1] !== match) {
        list.push(match);
      }
    };

    for (const m of allMatches) {
      addMatchForTeam(m.homeTeam, m);
      if (m.awayTeam !== m.homeTeam) {
        addMatchForTeam(m.awayTeam, m);
      }
    }

    index = {
      uniqueTeams: Array.from(byRaw.values()),
      resultCache: new Map<string, T[]>(),
    };
    teamUniverseIndexCache.set(allMatches, index);
  }

  const cached = index.resultCache.get(teamName);
  if (cached) return cached;

  const targetProfile = getTeamProfile(teamName);
  if (!targetProfile) return [];

  const matchedSet = new Set<T>();
  for (const item of index.uniqueTeams) {
    if (scoreTeamProfiles(targetProfile, item.profile) > 0) {
      for (const m of item.matches) {
        matchedSet.add(m);
      }
    }
  }

  const result = Array.from(matchedSet);
  index.resultCache.set(teamName, result);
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
  fixtureAwayTeam?: string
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
        const side = resolveTeamSide(target, rawHome, rawAway);
        if (!side) continue;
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
        const side = resolveTeamSide(target, rawHome, rawAway);
        if (!side) continue;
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
        let isHomeFixture = true;

        if (hTarget && aTarget) {
          const alignment = resolveFixtureAlignment(hTarget, aTarget, rawHome, rawAway);
          if (!alignment.matched) continue;
          isHomeFixture = alignment.isHomeFixture;
        } else if (hTarget) {
          const side = resolveTeamSide(hTarget, rawHome, rawAway);
          if (!side) continue;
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

function mapTeamRecentFromHistorical(teamName: string, matches: HistoricalMatch[]): TeamFormMatch[] {
  if (!teamName || matches.length === 0) return [];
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
  options?: { computeSwingMultipliers?: boolean }
): HeadToHeadMeasurement {
  const homeRecentMatches = mapTeamRecentFromHistorical(homeTeam, homeHist);
  const awayRecentMatches = mapTeamRecentFromHistorical(awayTeam, awayHist);

  const sortedH2H = directH2H
    .filter(
      (m) =>
        !isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam) &&
        resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam).matched
    )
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
      const normDate = normalizeDateStr(m.matchDate);
      seenKeys.add(`${normDate}__${m.homeTeam.toLowerCase().trim()}__${m.awayTeam.toLowerCase().trim()}`);
    }
  }

  const projected: HistoricalMatch[] = [];
  const iter = measurements instanceof Map ? measurements.values() : measurements;

  const ingestRecentList = (clubName: string | undefined, items: TeamFormMatch[] | undefined) => {
    const club = String(clubName || '').trim();
    if (!club || !Array.isArray(items) || items.length === 0) return;

    for (const item of items) {
      if (!item?.date || !item?.opponent) continue;
      const opp = String(item.opponent).trim();
      if (!opp || opp.toLowerCase() === club.toLowerCase()) continue;

      const gf = Number(item.goalsFor);
      const ga = Number(item.goalsAgainst);
      if (!Number.isFinite(gf) || !Number.isFinite(ga) || gf < 0 || ga < 0) continue;

      const normDate = normalizeDateStr(item.date);
      if (!normDate || normDate.length < 8) continue;

      const homeTeam = item.isHome ? club : opp;
      const awayTeam = item.isHome ? opp : club;
      const fthg = item.isHome ? gf : ga;
      const ftag = item.isHome ? ga : gf;

      if (isSimulationLeague(undefined, item.competition, undefined, undefined, undefined, homeTeam, awayTeam)) {
        continue;
      }

      const key = `${normDate}__${homeTeam.toLowerCase()}__${awayTeam.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const { div, leagueName } = resolveProjectedCompetition(item.competition);
      const ftr: 'H' | 'D' | 'A' = fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D';
      const idSlug = `${normDate}_${homeTeam.slice(0, 12)}_${awayTeam.slice(0, 12)}`
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '');

      projected.push({
        id: `h2h_proj_${idSlug}_${projected.length}`,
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
    }
  };

  for (const m of iter) {
    if (!m) continue;
    ingestRecentList(m.homeClub, m.homeRecentMatches);
    ingestRecentList(m.awayClub, m.awayRecentMatches);
  }

  return projected;
}
