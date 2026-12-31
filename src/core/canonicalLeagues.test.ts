import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_LEAGUES,
  getCanonicalLeagues,
  getMarqueeCanonicalLeagues,
} from './canonicalLeagues.js';
import {
  findRegisteredMelbetLeague,
  getRegisteredMelbetLeagues,
  isUnpredictableLeague,
  mapTournamentToLeagueCode,
  registerMelbetLeagues,
} from './leagueMapper.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';

// Old hard-coded lists, transcribed verbatim from main @ 48c7bee
// (git show 48c7bee:src/services/flashscoreScraperService.ts) before they
// were replaced by derivations from the canonical list. They pin the
// behaviour the derivations must preserve.

// Old getMarqueeLeagues() — 29 entries.
const OLD_MARQUEE: Array<{ code: string; name: string; country: string; url: string }> = [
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

// Old getKnownStandingsUrlMap() — 69 keys (key -> path; names/countries
// intentionally not pinned: canonical names differ for a few leagues,
// e.g. "EFL Championship" is now "England: Championship").
const OLD_URL_MAP: Array<[string, string]> = [
  ['europe_champions_league', '/football/europe/champions-league/'],
  ['europe_champions_league_league_phase', '/football/europe/champions-league/'],
  ['europe_uefa_champions_league', '/football/europe/champions-league/'],
  ['ucl', '/football/europe/champions-league/'],
  ['europe_europa_league', '/football/europe/europa-league/'],
  ['europe_uefa_europa_league', '/football/europe/europa-league/'],
  ['europe_europa_league_league_phase', '/football/europe/europa-league/'],
  ['uel', '/football/europe/europa-league/'],
  ['europe_uefa_conference_league', '/football/europe/conference-league/'],
  ['europe_conference_league_league_phase', '/football/europe/conference-league/'],
  ['ucol', '/football/europe/conference-league/'],
  ['uecl', '/football/europe/conference-league/'],
  ['england_premier_league', '/football/england/premier-league/'],
  ['e0', '/football/england/premier-league/'],
  ['england_championship', '/football/england/championship/'],
  ['e1', '/football/england/championship/'],
  ['spain_la_liga', '/football/spain/laliga/'],
  ['spain_laliga', '/football/spain/laliga/'],
  ['sp1', '/football/spain/laliga/'],
  ['spain_la_liga_2', '/football/spain/laliga2/'],
  ['spain_laliga2', '/football/spain/laliga2/'],
  ['germany_bundesliga', '/football/germany/bundesliga/'],
  ['d1', '/football/germany/bundesliga/'],
  ['germany_2_bundesliga', '/football/germany/2-bundesliga/'],
  ['d2', '/football/germany/2-bundesliga/'],
  ['italy_serie_a', '/football/italy/serie-a/'],
  ['i1', '/football/italy/serie-a/'],
  ['italy_serie_b', '/football/italy/serie-b/'],
  ['france_ligue_1', '/football/france/ligue-1/'],
  ['f1', '/football/france/ligue-1/'],
  ['france_ligue_2', '/football/france/ligue-2/'],
  ['netherlands_eredivisie', '/football/netherlands/eredivisie/'],
  ['n1', '/football/netherlands/eredivisie/'],
  ['nl1', '/football/netherlands/eredivisie/'],
  ['portugal_primeira_liga', '/football/portugal/liga-portugal/'],
  ['portugal_liga_portugal', '/football/portugal/liga-portugal/'],
  ['p1', '/football/portugal/liga-portugal/'],
  ['po1', '/football/portugal/liga-portugal/'],
  ['turkey_super_lig', '/football/turkey/super-lig/'],
  ['belgium_jupiler_pro_league', '/football/belgium/jupiler-pro-league/'],
  ['belgium_jupiler_league', '/football/belgium/jupiler-pro-league/'],
  ['scotland_premiership', '/football/scotland/premiership/'],
  ['austria_bundesliga', '/football/austria/bundesliga/'],
  ['switzerland_super_league', '/football/switzerland/super-league/'],
  ['denmark_superliga', '/football/denmark/superliga/'],
  ['norway_eliteserien', '/football/norway/eliteserien/'],
  ['sweden_allsvenskan', '/football/sweden/allsvenskan/'],
  ['greece_super_league', '/football/greece/super-league/'],
  ['greece_superleague_2', '/football/greece/super-league-2/'],
  ['poland_ekstraklasa', '/football/poland/ekstraklasa/'],
  ['mexico_liga_mx', '/football/mexico/liga-mx/'],
  ['argentina_liga_profesional', '/football/argentina/torneo-betano/'],
  ['japan_j1_league', '/football/japan/j1-league/'],
  ['south_korea_k_league_1', '/football/south-korea/k-league-1/'],
  ['england_football_league_trophy', '/football/england/efl-trophy/'],
  ['england_league_cup', '/football/england/efl-cup/'],
  ['albania_division_1', '/football/albania/kategoria-e-pare/'],
  ['international_oman_professional_league', '/football/oman/professional-league/'],
  ['nigeria_premier_league', '/football/nigeria/npfl/'],
  ['south_africa_premier_soccer_league', '/football/south-africa/betway-premiership/'],
  ['united_arab_emirates_uae_pro_league', '/football/united-arab-emirates/uae-league/'],
  ['united_arab_emirates_division_1', '/football/united-arab-emirates/division-1/'],
  ['saudi_arabia_saudi_professional_league', '/football/saudi-arabia/saudi-professional-league/'],
  ['saudi_arabia_division_1', '/football/saudi-arabia/division-1/'],
  ['saudi_arabia_division_2', '/football/saudi-arabia/division-2/'],
  ['israel_premier_league', '/football/israel/ligat-ha-al/'],
  ['turkey_turkish_super_cup', '/football/turkey/super-cup/'],
  ['russia_russian_championship_league_1', '/football/russia/fnl/'],
  ['india_super_league', '/football/india/isl/'],
];

// Codes/names that changed when the marquee list was canonicalised:
// same 29 anchor pages, canonical code/name instead of the legacy slug.
const MARQUEE_CODE_CANONICALISATIONS: Array<[string, string]> = [
  ['england_premier_league', 'E0'],
  ['spain_la_liga', 'SP1'],
  ['germany_bundesliga', 'D1'],
  ['italy_serie_a', 'I1'],
  ['france_ligue_1', 'F1'],
  ['europe_champions_league_league_phase', 'UCL'],
  ['europe_europa_league_league_phase', 'UEL'],
  ['europe_uefa_conference_league', 'UCOL'],
  ['netherlands_eredivisie', 'NL1'],
  ['portugal_primeira_liga', 'PO1'],
  ['belgium_jupiler_pro_league', 'belgium_jupiler_league'],
];

test('canonical list invariants: 175 entries, 158 Melbet, 17 Flashscore-only, 29 marquee', () => {
  assert.equal(CANONICAL_LEAGUES.length, 175);
  assert.equal(getCanonicalLeagues().length, 175);
  assert.equal(CANONICAL_LEAGUES.filter((l) => l.melbetChampId != null).length, 158);
  assert.equal(CANONICAL_LEAGUES.filter((l) => l.melbetChampId == null).length, 17);
  assert.equal(CANONICAL_LEAGUES.filter((l) => l.source === 'FLASHSCORE').length, 17);
  assert.equal(getMarqueeCanonicalLeagues().length, 29);

  const codes = new Set<string>();
  for (const l of CANONICAL_LEAGUES) {
    assert.ok(l.code && l.name && l.country, `entry missing code/name/country: ${JSON.stringify(l)}`);
    const upper = l.code.toUpperCase();
    assert.ok(!codes.has(upper), `duplicate canonical code: ${l.code}`);
    codes.add(upper);
    if (l.marquee) assert.ok(l.flashscoreUrl, `marquee entry ${l.code} has no flashscoreUrl`);
  }

  const champIds = new Set<number>();
  for (const l of CANONICAL_LEAGUES) {
    if (l.melbetChampId == null) continue;
    assert.ok(!champIds.has(l.melbetChampId), `duplicate melbetChampId: ${l.melbetChampId}`);
    champIds.add(l.melbetChampId);
    assert.ok(l.melbetRawTitle, `Melbet entry ${l.code} has no melbetRawTitle`);
  }
});

test('derived URL map returns the same path for every key of the old hard-coded map', () => {
  const derived = (flashscoreScraperService as any).getKnownStandingsUrlMap() as Record<
    string,
    { path: string; name: string; country: string }
  >;
  assert.equal(OLD_URL_MAP.length, 69);
  for (const [key, path] of OLD_URL_MAP) {
    assert.ok(derived[key], `derived URL map lost old key: ${key}`);
    assert.equal(derived[key].path, path, `old key ${key} changed path`);
  }
});

test('derived marquee list covers the same 29 anchor pages as the old hard-coded list', () => {
  const derived = (flashscoreScraperService as any).getMarqueeLeagues() as Array<{
    code: string;
    name: string;
    country: string;
    url: string;
  }>;
  assert.equal(derived.length, 29);
  assert.deepEqual(
    derived.map((m) => m.url).sort(),
    OLD_MARQUEE.map((m) => m.url).sort(),
    'marquee URLs changed'
  );
  for (const old of OLD_MARQUEE) {
    const match = derived.find((m) => m.url === old.url);
    assert.ok(match, `marquee page lost: ${old.url}`);
    assert.equal(match.country, old.country, `marquee ${old.url} changed country`);
  }
  // Canonicalised codes: same page, canonical code instead of the legacy slug.
  for (const [oldCode, canonicalCode] of MARQUEE_CODE_CANONICALISATIONS) {
    const oldEntry = OLD_MARQUEE.find((m) => m.code === oldCode)!;
    const match = derived.find((m) => m.url === oldEntry.url)!;
    assert.equal(match.code, canonicalCode, `marquee ${oldEntry.url} code`);
  }
  for (const m of derived) assert.ok(m.url, `marquee ${m.code} has no url`);
});

test('isUnpredictableLeague agrees with the canonical unpredictable flag for every entry', () => {
  for (const l of CANONICAL_LEAGUES) {
    assert.equal(
      isUnpredictableLeague(l.code, l.name),
      l.unpredictable,
      `${l.code} (${l.name})`
    );
  }
});

test('round-trip mapping: every Melbet entry maps from its own raw title back to its code', () => {
  for (const l of CANONICAL_LEAGUES) {
    if (l.melbetChampId == null || !l.melbetRawTitle) continue;
    const mapped = mapTournamentToLeagueCode(l.melbetRawTitle, l.country);
    assert.equal(mapped.code, l.code, `${l.code} from ${JSON.stringify(l.melbetRawTitle)}`);
  }
});

test('cold-start seeding: canonical Melbet leagues resolve before any live fetch', () => {
  assert.equal(getRegisteredMelbetLeagues().length, 158);
  assert.equal(findRegisteredMelbetLeague('E0')?.code, 'E0');
  assert.equal(findRegisteredMelbetLeague('saudi_arabia_division_3')?.code, 'saudi_arabia_division_3');
  assert.equal(findRegisteredMelbetLeague('England. Premier League', 'England')?.code, 'E0');
});

test('live registerMelbetLeagues still replaces the canonical seed wholesale', () => {
  const seed = getRegisteredMelbetLeagues();
  try {
    registerMelbetLeagues([
      { champId: 1, code: 'TEST_LEAGUE', name: 'Test League', rawTitle: 'Test League', country: 'Testland', aliases: ['TEST_LEAGUE'] },
    ]);
    assert.equal(getRegisteredMelbetLeagues().length, 1);
    assert.equal(findRegisteredMelbetLeague('E0'), undefined);
    assert.equal(findRegisteredMelbetLeague('TEST_LEAGUE')?.code, 'TEST_LEAGUE');
  } finally {
    registerMelbetLeagues(seed);
    assert.equal(findRegisteredMelbetLeague('E0')?.code, 'E0');
  }
});
