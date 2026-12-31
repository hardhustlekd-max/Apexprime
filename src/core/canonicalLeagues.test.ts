import test from 'node:test';
import assert from 'node:assert/strict';
import { CANONICAL_LEAGUES, getCanonicalLeagues } from './canonicalLeagues.js';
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

test('canonical list invariants: 175 entries, 158 Melbet, 17 Flashscore-only', () => {
  assert.equal(CANONICAL_LEAGUES.length, 175);
  assert.equal(getCanonicalLeagues().length, 175);
  assert.equal(CANONICAL_LEAGUES.filter((l) => l.melbetChampId != null).length, 158);
  assert.equal(CANONICAL_LEAGUES.filter((l) => l.melbetChampId == null).length, 17);
  assert.equal(CANONICAL_LEAGUES.filter((l) => l.source === 'FLASHSCORE').length, 17);

  const codes = new Set<string>();
  for (const l of CANONICAL_LEAGUES) {
    assert.ok(l.code && l.name && l.country, `entry missing code/name/country: ${JSON.stringify(l)}`);
    const upper = l.code.toUpperCase();
    assert.ok(!codes.has(upper), `duplicate canonical code: ${l.code}`);
    codes.add(upper);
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
