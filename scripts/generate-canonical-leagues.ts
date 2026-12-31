#!/usr/bin/env npx tsx
/**
 * generate-canonical-leagues.ts — builds src/core/canonicalLeagues.ts, the
 * SINGLE source of truth for leagues in Apexprime.
 *
 * Inputs (all committed, all traceable — nothing invented):
 * - scripts/melbet-championships-2026-12-31.json — the live Melbet football
 *   championship list (GetSportsShortZip, sports=1, 2026-12-31, 206 entries).
 * - MARQUEE_SEED below — transcribed once from
 *   flashscoreScraperService.getMarqueeLeagues() (29 leagues). After this
 *   generation the service derives its marquee list from the canonical file;
 *   this constant is the one-time bridge, do not extend it.
 * - URL_MAP_SEED below — transcribed once from
 *   flashscoreScraperService.getKnownStandingsUrlMap() (69 keys). After this
 *   generation the service derives its standings URL map from the canonical
 *   file; this constant is the one-time bridge, do not extend it.
 * - The previous src/core/canonicalLeagues.ts (imported) — the fallback
 *   list for the cold-path mirror, and the carry-over source for
 *   Flashscore-only entries (replaces the deleted globalLeaguesDataset).
 *
 * Mapping / filter / classification logic below MIRRORS the app code
 * (copied, not imported, to avoid a circular import: leagueMapper.ts will
 * import the generated file):
 * - cleanStr / extractCountryAndTitle / mapTournamentToLeagueCode (cold path,
 *   i.e. without the registered-Melbet step 0) — src/core/leagueMapper.ts
 * - CYBER_OR_VIRTUAL_PATTERN / NON_MATCH_CHAMPIONSHIP_PATTERN —
 *   src/services/melbetOddsService.ts (the buildActiveLeaguesFromRaw filter)
 * - isSimulationLeague — imported (src/core/simulationLeagues.ts has no
 *   imports, so no cycle)
 * - isUnpredictableLeague patterns — src/core/leagueMapper.ts
 *
 * Correctness is guarded by src/core/canonicalLeagues.test.ts, which checks
 * the generated file against the live app code (round-trip mapping, URL-map
 * equivalence, unpredictable agreement). If this file's mirrors drift from
 * the app code, those tests fail — fix the mirror, re-run the generator.
 *
 * Usage: npx tsx scripts/generate-canonical-leagues.ts
 *   (writes src/core/canonicalLeagues.ts; prints a merge report)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANONICAL_LEAGUES } from '../src/core/canonicalLeagues.js';
import { isSimulationLeague } from '../src/core/simulationLeagues.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const OUT_PATH = join(REPO, 'src', 'core', 'canonicalLeagues.ts');

// ---------------------------------------------------------------------------
// Mirrors of app code (see header). Keep in sync with the sources named.
// ---------------------------------------------------------------------------

function cleanStr(val: string): string {
  return val
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// Mirror of extractCountryAndTitle (leagueMapper.ts). The KNOWN_TITLE_COUNTRIES
// fallback is omitted: it is only reachable when no explicit country is
// given, and every generator input carries an explicit country.
function extractCountryAndTitle(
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

  if (country && country.toLowerCase() !== 'international') {
    const esc = country.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

// Mirror of mapTournamentToLeagueCode (leagueMapper.ts) WITHOUT step 0
// (registered-Melbet lookup): at generation time no Melbet list is
// registered yet, so the cold path is the correct one — it is also the path
// the live buildActiveLeaguesFromRaw takes on the first fetch.
function mapToLeagueCodeCold(
  tournament: string,
  country: string
): { code: string; name: string } {
  const preCleaned = String(tournament || '').replace(/^[A-Z\s]+:\s*/, '').trim();
  const parsed = extractCountryAndTitle(preCleaned, country);
  const cleanedTournament = parsed.tournament;
  const trimmedCountry = parsed.country === 'International' ? '' : parsed.country;

  const cleanedLower = cleanedTournament.toLowerCase();
  const cleanedCompact = cleanedLower.replace(/\s+/g, '');
  const countryLower = trimmedCountry.toLowerCase();

  const matchesCountry = (l: (typeof CANONICAL_LEAGUES)[number]) =>
    l.country?.toLowerCase() === countryLower ||
    countryLower === 'international' ||
    (countryLower === '' && l.country?.toLowerCase() === 'europe');

  // Canonical display names: full ("England: Championship") and stripped ("Championship").
  const canonNames = (l: (typeof CANONICAL_LEAGUES)[number]): string[] => {
    const full = l.name.toLowerCase();
    const idx = l.name.indexOf(': ');
    const stripped = (idx > 0 ? l.name.slice(idx + 2) : l.name).toLowerCase();
    return stripped === full ? [full] : [full, stripped];
  };

  const exactMatch = CANONICAL_LEAGUES.find((l) => {
    if (!matchesCountry(l)) return false;
    return canonNames(l).some(
      (ln) => ln === cleanedLower || ln.replace(/\s+/g, '') === cleanedCompact
    );
  });
  if (exactMatch) {
    return { code: exactMatch.code, name: exactMatch.name };
  }

  if (cleanedLower.length > 0) {
    const subMatch = CANONICAL_LEAGUES.find(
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

// Mirrors of the Melbet championship filters (melbetOddsService.ts).
const CYBER_OR_VIRTUAL_PATTERN =
  /\b(cyber|esports?|e-football|efootball|simulated|srl|virtual|3x3|4x4|5x5|short football|volta|fc\s*2[456])\b/i;
const NON_MATCH_CHAMPIONSHIP_PATTERN =
  /\b(cyber|esports?|e-football|efootball|simulated|srl|virtual|3x3|4x4|5x5|short football|volta|fc\s*2[456]|specials?|enhanced|daily specials?|alternative|corners?|yellow cards?|red cards?|bookings?|fouls?|shots?|offsides?|throw-ins?|penalties|statistics|stats|player|to score|outright|winner|top scorer|transfers?|fantasy)\b/i;

// Mirrors of the unpredictable-league classification (leagueMapper.ts).
const FRIENDLY_COMP_PATTERN = /\b(?:friendly|friendlies|club\s+friendly)\b/i;
const YOUTH_ACADEMY_PATTERN =
  /\b(?:u\s*-?\s*(?:1[0-9]|2[0-3])|under\s*-?\s*(?:1[0-9]|2[0-3])|youth|juvenil|junior|academy|reserve(?:s|\s+league)?|primavera|next\s*gen|development\s+league|elite\s+league\s+u\d+|premier\s+league\s+2|pl2)\b/i;
const LOW_DIVISION_PATTERN =
  /\b(?:division\s*3|3rd\s+division|third\s+division|div\s*3|liga\s*3|3\s*\.?\s*liga|serie\s*d)\b/i;

function isUnpredictableMirrored(code?: string | null, name?: string | null): boolean {
  const text = [code, name]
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

// ---------------------------------------------------------------------------
// One-time bridge seeds (transcribed from the code named in the header).
// Do not extend: after this generation the app derives these from the
// canonical file. They exist only so the generator can merge them once.
// ---------------------------------------------------------------------------

const MARQUEE_SEED: Array<{ code: string; name: string; country: string; url: string }> = [
  { code: 'england_premier_league', name: 'Premier League', country: 'England', url: '/football/england/premier-league/' },
  { code: 'spain_la_liga', name: 'La Liga', country: 'Spain', url: '/football/spain/laliga/' },
  { code: 'germany_bundesliga', name: 'Bundesliga', country: 'Germany', url: '/football/germany/bundesliga/' },
  { code: 'italy_serie_a', name: 'Serie A', country: 'Italy', url: '/football/italy/serie-a/' },
  { code: 'france_ligue_1', name: 'Ligue 1', country: 'France', url: '/football/france/ligue-1/' },
  { code: 'europe_champions_league_league_phase', name: 'UEFA Champions League', country: 'Europe', url: '/football/europe/champions-league/' },
  { code: 'europe_europa_league_league_phase', name: 'UEFA Europa League', country: 'Europe', url: '/football/europe/europa-league/' },
  { code: 'europe_uefa_conference_league', name: 'UEFA Conference League', country: 'Europe', url: '/football/europe/conference-league/' },
  { code: 'england_championship', name: 'EFL Championship', country: 'England', url: '/football/england/championship/' },
  { code: 'netherlands_eredivisie', name: 'Eredivisie', country: 'Netherlands', url: '/football/netherlands/eredivisie/' },
  { code: 'portugal_primeira_liga', name: 'Liga Portugal', country: 'Portugal', url: '/football/portugal/liga-portugal/' },
  { code: 'germany_2_bundesliga', name: '2. Bundesliga', country: 'Germany', url: '/football/germany/2-bundesliga/' },
  { code: 'france_ligue_2', name: 'Ligue 2', country: 'France', url: '/football/france/ligue-2/' },
  { code: 'italy_serie_b', name: 'Serie B', country: 'Italy', url: '/football/italy/serie-b/' },
  { code: 'spain_la_liga_2', name: 'LaLiga2', country: 'Spain', url: '/football/spain/laliga2/' },
  { code: 'turkey_super_lig', name: 'Süper Lig', country: 'Turkey', url: '/football/turkey/super-lig/' },
  { code: 'belgium_jupiler_pro_league', name: 'Jupiler Pro League', country: 'Belgium', url: '/football/belgium/jupiler-pro-league/' },
  { code: 'scotland_premiership', name: 'Premiership', country: 'Scotland', url: '/football/scotland/premiership/' },
  { code: 'austria_bundesliga', name: 'Bundesliga', country: 'Austria', url: '/football/austria/bundesliga/' },
  { code: 'switzerland_super_league', name: 'Super League', country: 'Switzerland', url: '/football/switzerland/super-league/' },
  { code: 'denmark_superliga', name: 'Superliga', country: 'Denmark', url: '/football/denmark/superliga/' },
  { code: 'norway_eliteserien', name: 'Eliteserien', country: 'Norway', url: '/football/norway/eliteserien/' },
  { code: 'sweden_allsvenskan', name: 'Allsvenskan', country: 'Sweden', url: '/football/sweden/allsvenskan/' },
  { code: 'greece_super_league', name: 'Super League', country: 'Greece', url: '/football/greece/super-league/' },
  { code: 'poland_ekstraklasa', name: 'Ekstraklasa', country: 'Poland', url: '/football/poland/ekstraklasa/' },
  { code: 'mexico_liga_mx', name: 'Liga MX', country: 'Mexico', url: '/football/mexico/liga-mx/' },
  { code: 'argentina_liga_profesional', name: 'Torneo Betano', country: 'Argentina', url: '/football/argentina/torneo-betano/' },
  { code: 'japan_j1_league', name: 'J1 League', country: 'Japan', url: '/football/japan/j1-league/' },
  { code: 'south_korea_k_league_1', name: 'K League 1', country: 'South Korea', url: '/football/south-korea/k-league-1/' },
];

const URL_MAP_SEED: Array<{ key: string; path: string; name: string; country: string }> = [
  { key: 'europe_champions_league', path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
  { key: 'europe_champions_league_league_phase', path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
  { key: 'europe_uefa_champions_league', path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
  { key: 'ucl', path: '/football/europe/champions-league/', name: 'UEFA Champions League', country: 'Europe' },
  { key: 'europe_europa_league', path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
  { key: 'europe_uefa_europa_league', path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
  { key: 'europe_europa_league_league_phase', path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
  { key: 'uel', path: '/football/europe/europa-league/', name: 'UEFA Europa League', country: 'Europe' },
  { key: 'europe_uefa_conference_league', path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
  { key: 'europe_conference_league_league_phase', path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
  { key: 'ucol', path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
  { key: 'uecl', path: '/football/europe/conference-league/', name: 'UEFA Conference League', country: 'Europe' },
  { key: 'england_premier_league', path: '/football/england/premier-league/', name: 'Premier League', country: 'England' },
  { key: 'e0', path: '/football/england/premier-league/', name: 'Premier League', country: 'England' },
  { key: 'england_championship', path: '/football/england/championship/', name: 'EFL Championship', country: 'England' },
  { key: 'e1', path: '/football/england/championship/', name: 'EFL Championship', country: 'England' },
  { key: 'spain_la_liga', path: '/football/spain/laliga/', name: 'La Liga', country: 'Spain' },
  { key: 'spain_laliga', path: '/football/spain/laliga/', name: 'La Liga', country: 'Spain' },
  { key: 'sp1', path: '/football/spain/laliga/', name: 'La Liga', country: 'Spain' },
  { key: 'spain_la_liga_2', path: '/football/spain/laliga2/', name: 'LaLiga2', country: 'Spain' },
  { key: 'spain_laliga2', path: '/football/spain/laliga2/', name: 'LaLiga2', country: 'Spain' },
  { key: 'germany_bundesliga', path: '/football/germany/bundesliga/', name: 'Bundesliga', country: 'Germany' },
  { key: 'd1', path: '/football/germany/bundesliga/', name: 'Bundesliga', country: 'Germany' },
  { key: 'germany_2_bundesliga', path: '/football/germany/2-bundesliga/', name: '2. Bundesliga', country: 'Germany' },
  { key: 'd2', path: '/football/germany/2-bundesliga/', name: '2. Bundesliga', country: 'Germany' },
  { key: 'italy_serie_a', path: '/football/italy/serie-a/', name: 'Serie A', country: 'Italy' },
  { key: 'i1', path: '/football/italy/serie-a/', name: 'Serie A', country: 'Italy' },
  { key: 'italy_serie_b', path: '/football/italy/serie-b/', name: 'Serie B', country: 'Italy' },
  { key: 'france_ligue_1', path: '/football/france/ligue-1/', name: 'Ligue 1', country: 'France' },
  { key: 'f1', path: '/football/france/ligue-1/', name: 'Ligue 1', country: 'France' },
  { key: 'france_ligue_2', path: '/football/france/ligue-2/', name: 'Ligue 2', country: 'France' },
  { key: 'netherlands_eredivisie', path: '/football/netherlands/eredivisie/', name: 'Eredivisie', country: 'Netherlands' },
  { key: 'n1', path: '/football/netherlands/eredivisie/', name: 'Eredivisie', country: 'Netherlands' },
  { key: 'nl1', path: '/football/netherlands/eredivisie/', name: 'Eredivisie', country: 'Netherlands' },
  { key: 'portugal_primeira_liga', path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
  { key: 'portugal_liga_portugal', path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
  { key: 'p1', path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
  { key: 'po1', path: '/football/portugal/liga-portugal/', name: 'Liga Portugal', country: 'Portugal' },
  { key: 'turkey_super_lig', path: '/football/turkey/super-lig/', name: 'Süper Lig', country: 'Turkey' },
  { key: 'belgium_jupiler_pro_league', path: '/football/belgium/jupiler-pro-league/', name: 'Jupiler Pro League', country: 'Belgium' },
  { key: 'belgium_jupiler_league', path: '/football/belgium/jupiler-pro-league/', name: 'Jupiler Pro League', country: 'Belgium' },
  { key: 'scotland_premiership', path: '/football/scotland/premiership/', name: 'Premiership', country: 'Scotland' },
  { key: 'austria_bundesliga', path: '/football/austria/bundesliga/', name: 'Bundesliga', country: 'Austria' },
  { key: 'switzerland_super_league', path: '/football/switzerland/super-league/', name: 'Super League', country: 'Switzerland' },
  { key: 'denmark_superliga', path: '/football/denmark/superliga/', name: 'Superliga', country: 'Denmark' },
  { key: 'norway_eliteserien', path: '/football/norway/eliteserien/', name: 'Eliteserien', country: 'Norway' },
  { key: 'sweden_allsvenskan', path: '/football/sweden/allsvenskan/', name: 'Allsvenskan', country: 'Sweden' },
  { key: 'greece_super_league', path: '/football/greece/super-league/', name: 'Super League', country: 'Greece' },
  { key: 'greece_superleague_2', path: '/football/greece/super-league-2/', name: 'Super League 2', country: 'Greece' },
  { key: 'poland_ekstraklasa', path: '/football/poland/ekstraklasa/', name: 'Ekstraklasa', country: 'Poland' },
  { key: 'mexico_liga_mx', path: '/football/mexico/liga-mx/', name: 'Liga MX', country: 'Mexico' },
  { key: 'argentina_liga_profesional', path: '/football/argentina/torneo-betano/', name: 'Torneo Betano', country: 'Argentina' },
  { key: 'japan_j1_league', path: '/football/japan/j1-league/', name: 'J1 League', country: 'Japan' },
  { key: 'south_korea_k_league_1', path: '/football/south-korea/k-league-1/', name: 'K League 1', country: 'South Korea' },
  { key: 'england_football_league_trophy', path: '/football/england/efl-trophy/', name: 'EFL Trophy', country: 'England' },
  { key: 'england_league_cup', path: '/football/england/efl-cup/', name: 'EFL Cup', country: 'England' },
  { key: 'albania_division_1', path: '/football/albania/kategoria-e-pare/', name: 'First Division', country: 'Albania' },
  { key: 'international_oman_professional_league', path: '/football/oman/professional-league/', name: 'Professional League', country: 'Oman' },
  { key: 'nigeria_premier_league', path: '/football/nigeria/npfl/', name: 'NPFL', country: 'Nigeria' },
  { key: 'south_africa_premier_soccer_league', path: '/football/south-africa/betway-premiership/', name: 'Betway Premiership', country: 'South Africa' },
  { key: 'united_arab_emirates_uae_pro_league', path: '/football/united-arab-emirates/uae-league/', name: 'UAE Pro League', country: 'United Arab Emirates' },
  { key: 'united_arab_emirates_division_1', path: '/football/united-arab-emirates/division-1/', name: 'Division 1', country: 'United Arab Emirates' },
  { key: 'saudi_arabia_saudi_professional_league', path: '/football/saudi-arabia/saudi-professional-league/', name: 'Saudi Professional League', country: 'Saudi Arabia' },
  { key: 'saudi_arabia_division_1', path: '/football/saudi-arabia/division-1/', name: 'Division 1', country: 'Saudi Arabia' },
  { key: 'saudi_arabia_division_2', path: '/football/saudi-arabia/division-2/', name: 'Division 2', country: 'Saudi Arabia' },
  { key: 'israel_premier_league', path: '/football/israel/ligat-ha-al/', name: "Ligat ha'Al", country: 'Israel' },
  { key: 'turkey_turkish_super_cup', path: '/football/turkey/super-cup/', name: 'Super Cup', country: 'Turkey' },
  { key: 'russia_russian_championship_league_1', path: '/football/russia/fnl/', name: 'FNL', country: 'Russia' },
  { key: 'india_super_league', path: '/football/india/isl/', name: 'ISL', country: 'India' },
];

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

interface CanonicalLeagueInput {
  code: string;
  name: string;
  country: string;
  melbetChampId: number | null;
  melbetRawTitle: string | null;
  flashscoreUrl: string | null;
  source: 'MELBET' | 'FLASHSCORE' | 'BOTH';
  marquee: boolean;
  unpredictable: boolean;
}

interface MelbetChampInput {
  L?: string;
  LI?: number;
  CN?: string;
  GC?: number;
}

function main(): void {
  const raw = JSON.parse(
    readFileSync(join(REPO, 'scripts', 'melbet-championships-2026-12-31.json'), 'utf-8')
  ) as MelbetChampInput[];
  console.log(`Melbet feed snapshot: ${raw.length} championships`);

  const byCode = new Map<string, CanonicalLeagueInput>();
  const byMelbetId = new Map<number, CanonicalLeagueInput>();
  const filteredTitles: string[] = [];
  const codeCollisions: string[] = [];

  // 1. Melbet championships, highest game count first (dedupe keeps the biggest).
  const sorted = raw.slice().sort((a, b) => (b.GC || 0) - (a.GC || 0) || (a.LI || 0) - (b.LI || 0));
  for (const champ of sorted) {
    const rawTitle = String(champ.L || '').trim();
    const li = typeof champ.LI === 'number' ? champ.LI : 0;
    const rawCountry = String(champ.CN || '').trim();
    if (!rawTitle || li <= 0) continue;
    // Same filter as buildActiveLeaguesFromRaw (melbetOddsService.ts).
    if (NON_MATCH_CHAMPIONSHIP_PATTERN.test(rawTitle) || CYBER_OR_VIRTUAL_PATTERN.test(rawTitle)) {
      filteredTitles.push(rawTitle);
      continue;
    }
    const parsed = extractCountryAndTitle(rawTitle, rawCountry);
    if (isSimulationLeague(undefined, parsed.tournament, parsed.country, undefined, rawTitle)) {
      filteredTitles.push(rawTitle);
      continue;
    }
    const mapped = mapToLeagueCodeCold(rawTitle, parsed.country === 'International' ? '' : parsed.country);
    if (!mapped.code || mapped.code === 'all') continue;
    const key = cleanStr(mapped.code);
    const existing = byCode.get(key);
    if (existing) {
      codeCollisions.push(`${mapped.code}: kept LI ${existing.melbetChampId} (${existing.melbetRawTitle}) over LI ${li} (${rawTitle})`);
      continue;
    }
    if (byMelbetId.has(li)) {
      console.warn(`[generate] duplicate Melbet LI ${li} for ${rawTitle} — kept first`);
    }
    const entry: CanonicalLeagueInput = {
      code: mapped.code,
      name: mapped.name,
      country: parsed.country,
      melbetChampId: li,
      melbetRawTitle: rawTitle,
      flashscoreUrl: null,
      source: 'MELBET',
      marquee: false,
      unpredictable: isUnpredictableMirrored(mapped.code, mapped.name),
    };
    byCode.set(key, entry);
    byMelbetId.set(li, entry);
  }
  console.log(`Melbet kept: ${byCode.size}; filtered out: ${filteredTitles.length}`);
  for (const t of filteredTitles) console.log(`  filtered: ${t}`);
  for (const c of codeCollisions) console.log(`  collision: ${c}`);

  // 2. Carry over Flashscore-only entries from the previous canonical list
  // (they are not on Melbet, so step 1 cannot recreate them). URLs are
  // carried as null on purpose: the URL-map and marquee passes below
  // re-attach them from the seeds, and a pre-attached URL would make pass 3
  // mistake alias keys for new leagues (it keys on unattached paths).
  const carriedOver: string[] = [];
  for (const prev of CANONICAL_LEAGUES) {
    if (prev.melbetChampId != null) continue;
    const key = cleanStr(prev.code);
    if (byCode.has(key)) continue;
    const entry: CanonicalLeagueInput = {
      code: prev.code,
      name: prev.name,
      country: prev.country || 'International',
      melbetChampId: null,
      melbetRawTitle: null,
      flashscoreUrl: null,
      source: 'FLASHSCORE',
      marquee: prev.marquee,
      unpredictable: isUnpredictableMirrored(prev.code, prev.name),
    };
    byCode.set(key, entry);
    carriedOver.push(prev.code);
  }
  console.log(`Flashscore-only carried over: ${carriedOver.join(', ') || 'none'}`);

  const stripCountryPrefix = (name: string, country: string): string => {
    const prefix = `${country}: `;
    return name.startsWith(prefix) ? name.slice(prefix.length) : name;
  };

  // 3. Standings URL map, in three passes so alias keys never create entries.
  // Pass 1: exact code match (case-insensitive).
  const attachedPaths = new Set<string>();
  for (const u of URL_MAP_SEED) {
    const hit = byCode.get(cleanStr(u.key));
    if (hit && !hit.flashscoreUrl) {
      hit.flashscoreUrl = u.path;
      attachedPaths.add(u.path);
    }
  }
  // Pass 2: (country, tournament name) match.
  for (const u of URL_MAP_SEED) {
    if (attachedPaths.has(u.path)) continue;
    for (const e of byCode.values()) {
      if (e.flashscoreUrl) continue;
      if (
        cleanStr(e.country) === cleanStr(u.country) &&
        cleanStr(stripCountryPrefix(e.name, e.country)) === cleanStr(u.name)
      ) {
        e.flashscoreUrl = u.path;
        attachedPaths.add(u.path);
        break;
      }
    }
  }
  // Pass 3: keys whose path is still unattached are real Flashscore-only leagues.
  const urlOnlyAdded: string[] = [];
  let urlAliasesSkipped = 0;
  for (const u of URL_MAP_SEED) {
    if (attachedPaths.has(u.path)) {
      urlAliasesSkipped++;
      continue;
    }
    const key = cleanStr(u.key);
    if (byCode.has(key)) {
      // Same code, different path: keep the first path, note the alias.
      urlAliasesSkipped++;
      continue;
    }
    const entry: CanonicalLeagueInput = {
      code: u.key,
      name: u.name,
      country: u.country,
      melbetChampId: null,
      melbetRawTitle: null,
      flashscoreUrl: u.path,
      source: 'FLASHSCORE',
      marquee: false,
      unpredictable: isUnpredictableMirrored(u.key, u.name),
    };
    byCode.set(key, entry);
    attachedPaths.add(u.path);
    urlOnlyAdded.push(u.key);
  }
  console.log(`URL-map-only added: ${urlOnlyAdded.join(', ') || 'none'}; alias keys skipped: ${urlAliasesSkipped}`);

  // 4. Marquee list: match by Flashscore URL first, then by code; else create.
  const marqueeCreated: string[] = [];
  const marqueeMatched: string[] = [];
  for (const m of MARQUEE_SEED) {
    let hit: CanonicalLeagueInput | undefined;
    for (const e of byCode.values()) {
      if (e.flashscoreUrl && e.flashscoreUrl === m.url) {
        hit = e;
        break;
      }
    }
    if (!hit) hit = byCode.get(cleanStr(m.code));
    if (hit) {
      hit.marquee = true;
      if (!hit.flashscoreUrl) hit.flashscoreUrl = m.url;
      marqueeMatched.push(m.code);
    } else {
      const entry: CanonicalLeagueInput = {
        code: m.code,
        name: m.name,
        country: m.country,
        melbetChampId: null,
        melbetRawTitle: null,
        flashscoreUrl: m.url,
        source: 'FLASHSCORE',
        marquee: true,
        unpredictable: isUnpredictableMirrored(m.code, m.name),
      };
      byCode.set(cleanStr(m.code), entry);
      marqueeCreated.push(m.code);
    }
  }
  console.log(`Marquee matched: ${marqueeMatched.length}; marquee created: ${marqueeCreated.join(', ') || 'none'}`);

  // 5. Finalize source flags, sort, validate.
  const list = Array.from(byCode.values());
  for (const e of list) {
    e.source = e.melbetChampId != null && e.flashscoreUrl != null ? 'BOTH' : e.melbetChampId != null ? 'MELBET' : 'FLASHSCORE';
  }
  list.sort((a, b) =>
    a.country.localeCompare(b.country) || a.name.localeCompare(b.name) || a.code.localeCompare(b.code)
  );

  const seenCodes = new Set<string>();
  const seenIds = new Set<number>();
  for (const e of list) {
    const ck = e.code.toUpperCase();
    if (seenCodes.has(ck)) throw new Error(`duplicate canonical code: ${e.code}`);
    seenCodes.add(ck);
    if (!e.code || !e.name || !e.country) throw new Error(`missing required field: ${JSON.stringify(e)}`);
    if (e.melbetChampId != null) {
      if (seenIds.has(e.melbetChampId)) throw new Error(`duplicate Melbet champId: ${e.melbetChampId}`);
      seenIds.add(e.melbetChampId);
    }
  }

  const melbetCount = list.filter((e) => e.melbetChampId != null).length;
  const flashscoreOnly = list.filter((e) => e.melbetChampId == null).length;
  const withUrl = list.filter((e) => e.flashscoreUrl != null).length;
  const marqueeCount = list.filter((e) => e.marquee).length;
  const unpredictableCount = list.filter((e) => e.unpredictable).length;
  console.log(
    `TOTAL ${list.length} (Melbet-supported ${melbetCount}, Flashscore-only ${flashscoreOnly}, ` +
      `with Flashscore URL ${withUrl}, marquee ${marqueeCount}, unpredictable ${unpredictableCount})`
  );
  console.log('Flashscore-only leagues (melbet: null):');
  for (const e of list.filter((e) => e.melbetChampId == null)) {
    console.log(`  ${e.code} — ${e.country}: ${e.name} (url: ${e.flashscoreUrl || 'none'})`);
  }
  console.log('Melbet leagues with no known Flashscore URL (flashscore: null):');
  for (const e of list.filter((e) => e.melbetChampId != null && e.flashscoreUrl == null)) {
    console.log(`  ${e.code} — ${e.country}: ${e.name} (Melbet LI ${e.melbetChampId})`);
  }

  const esc = (v: string | null): string => (v == null ? 'null' : JSON.stringify(v));
  const lines: string[] = [];
  lines.push('/**');
  lines.push(' * CANONICAL LEAGUE LIST — the single source of truth for leagues in Apexprime.');
  lines.push(' *');
  lines.push(' * Generated by scripts/generate-canonical-leagues.ts from the live Melbet');
  lines.push(' * football championship list (2026-12-31, 206 championships) merged with the');
  lines.push(' * leagues the app already covers from Flashscore (marquee list, standings URL');
  lines.push(' * map, legacy global dataset). Do NOT hand-edit entries: re-run the generator');
  lines.push(' * with a fresh Melbet feed snapshot instead, so codes stay exactly what the');
  lines.push(' * app\'s own mapTournamentToLeagueCode produces (stored fixtures, predictions');
  lines.push(' * and registry rows are keyed by these codes).');
  lines.push(' *');
  lines.push(' * Each entry carries BOTH identities where they exist, and null where one side');
  lines.push(' * has no counterpart: melbetChampId / melbetRawTitle null = not on Melbet;');
  lines.push(' * flashscoreUrl null = no known Flashscore page (runtime tournament discovery');
  lines.push(' * fills it in). The live Melbet fetch remains the ongoing source of truth at');
  lines.push(' * runtime and refreshes this seed; this file is the cold-start seed and the');
  lines.push(' * list every consumer reads.');
  lines.push(' *');
  lines.push(' * Known duplicates by competition (same competition, two codes the app already');
  lines.push(' * uses — e.g. Melbet-mapped "spain_segunda_division" vs legacy');
  lines.push(' * "spain_la_liga_2"): both entries are kept deliberately. Merging them would');
  lines.push(' * orphan stored fixtures/predictions keyed by the dropped code; leagueMapper\'s');
  lines.push(' * alias groups remain the synonym layer for those pairs. A future code');
  lines.push(' * canonicalization needs a DB migration and is out of scope here.');
  lines.push(' */');
  lines.push('');
  lines.push('export interface CanonicalLeague {');
  lines.push('  /** Canonical code, exactly as mapTournamentToLeagueCode produces it. */');
  lines.push('  code: string;');
  lines.push('  /** Display name. */');
  lines.push('  name: string;');
  lines.push('  /** Country / region (Europe, World, Asia, …). */');
  lines.push('  country: string;');
  lines.push('  /** Melbet championship id (LI), or null when Melbet does not list it. */');
  lines.push('  melbetChampId: number | null;');
  lines.push('  /** Melbet title as listed (L), or null when not on Melbet. */');
  lines.push('  melbetRawTitle: string | null;');
  lines.push("  /** Flashscore page path ('/football/.../'), or null when unknown. */");
  lines.push('  flashscoreUrl: string | null;');
  lines.push("  /** Provenance: 'MELBET' | 'FLASHSCORE' | 'BOTH'. */");
  lines.push("  source: 'MELBET' | 'FLASHSCORE' | 'BOTH';");
  lines.push('  /** One of the 29 marquee anchor leagues (top-tier archives/backfill). */');
  lines.push('  marquee: boolean;');
  lines.push('  /** Un-predictable in practice (friendlies, youth/reserve, 3rd divisions). */');
  lines.push('  unpredictable: boolean;');
  lines.push('}');
  lines.push('');
  lines.push("export const CANONICAL_LEAGUES_SNAPSHOT_DATE = '2026-12-31';");
  lines.push('');
  lines.push('export const CANONICAL_LEAGUES: CanonicalLeague[] = [');
  for (const e of list) {
    lines.push(
      `  { code: ${esc(e.code)}, name: ${esc(e.name)}, country: ${esc(e.country)}, ` +
        `melbetChampId: ${e.melbetChampId == null ? 'null' : String(e.melbetChampId)}, ` +
        `melbetRawTitle: ${esc(e.melbetRawTitle)}, flashscoreUrl: ${esc(e.flashscoreUrl)}, ` +
        `source: ${esc(e.source)}, marquee: ${e.marquee}, unpredictable: ${e.unpredictable} },`
    );
  }
  lines.push('];');
  lines.push('');
  lines.push('const BY_CODE = new Map<string, CanonicalLeague>();');
  lines.push('const BY_MELBET_ID = new Map<number, CanonicalLeague>();');
  lines.push('for (const l of CANONICAL_LEAGUES) {');
  lines.push('  BY_CODE.set(l.code.toUpperCase(), l);');
  lines.push('  if (l.melbetChampId != null) BY_MELBET_ID.set(l.melbetChampId, l);');
  lines.push('}');
  lines.push('');
  lines.push('/** Canonical entry for a code (case-insensitive), or undefined. */');
  lines.push('export function getCanonicalLeague(code?: string | null): CanonicalLeague | undefined {');
  lines.push('  if (!code) return undefined;');
  lines.push('  return BY_CODE.get(String(code).toUpperCase());');
  lines.push('}');
  lines.push('');
  lines.push('/** All canonical leagues (the array itself — do not mutate). */');
  lines.push('export function getCanonicalLeagues(): CanonicalLeague[] {');
  lines.push('  return CANONICAL_LEAGUES;');
  lines.push('}');
  lines.push('');
  lines.push('/** The marquee anchor leagues. */');
  lines.push('export function getMarqueeCanonicalLeagues(): CanonicalLeague[] {');
  lines.push('  return CANONICAL_LEAGUES.filter((l) => l.marquee);');
  lines.push('}');
  lines.push('');
  lines.push('/** Canonical entry for a Melbet championship id, or undefined. */');
  lines.push('export function findCanonicalLeagueByMelbetChampId(champId: number): CanonicalLeague | undefined {');
  lines.push('  return BY_MELBET_ID.get(champId);');
  lines.push('}');
  lines.push('');
  lines.push('/** Known Flashscore page path for a league code, or null. */');
  lines.push('export function getCanonicalFlashscoreUrl(code?: string | null): string | null {');
  lines.push('  return getCanonicalLeague(code)?.flashscoreUrl ?? null;');
  lines.push('}');
  lines.push('');
  writeFileSync(OUT_PATH, lines.join('\n'), 'utf-8');
  console.log(`Wrote ${OUT_PATH} (${list.length} leagues)`);
}

main();
