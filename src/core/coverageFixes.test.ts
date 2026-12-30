import test from 'node:test';
import assert from 'node:assert/strict';
import { isUnpredictableLeague } from './leagueMapper.js';
import { countUniqueUnstartedFixtures } from './db.js';
import type { Fixture } from './types.js';

const base = (over: Partial<Fixture>): Fixture =>
  ({
    id: 'fs_1',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    matchDate: '2030-06-01',
    kickOffTime: '20:00',
    status: 'SCHEDULED',
    league: 'epl',
    leagueName: 'Premier League',
    ...over,
  }) as Fixture;

test('isUnpredictableLeague flags friendlies, youth and 3rd divisions only', () => {
  assert.equal(isUnpredictableLeague('world_club_friendlies', 'World: Club Friendlies'), true);
  assert.equal(isUnpredictableLeague('algeria_championship_u20', 'Algeria: Championship U20'), true);
  assert.equal(isUnpredictableLeague('italy_primavera', 'Italy: Campionato Nazionale Primavera'), true);
  assert.equal(isUnpredictableLeague('saudi_arabia_division_3', 'Saudi Arabia: Division 3'), true);
  assert.equal(isUnpredictableLeague('germany_3_liga', 'Germany: 3. Liga'), true);
  assert.equal(isUnpredictableLeague('italy_serie_d', 'Italy: Serie D'), true);
  assert.equal(isUnpredictableLeague('epl', 'Premier League'), false);
  assert.equal(isUnpredictableLeague('serie_a', 'Italy: Serie A'), false);
  assert.equal(isUnpredictableLeague('f1', 'Ligue 1'), false);
});

test('countUniqueUnstartedFixtures dedupes fs_/mb_ rows and drops dead rows', () => {
  const fixtures = [
    base({ id: 'fs_1' }),
    base({ id: 'mb_1' }), // same match, Melbet row — deduped
    base({ id: 'fs_2', homeTeam: 'Liverpool', awayTeam: 'Man City', matchDate: '2030-06-02' }),
    base({ id: 'fs_3', status: 'LIVE' }),
    base({ id: 'fs_4', status: 'POSTPONED' }),
    base({ id: 'fs_5', league: 'world_club_friendlies', leagueName: 'World: Club Friendlies' }),
    base({ id: 'fs_6', homeTeam: 'Team A (SRL)', awayTeam: 'Team B (SRL)', league: 'srl', leagueName: 'Simulated Reality League' }),
  ];
  assert.equal(countUniqueUnstartedFixtures(fixtures), 2);
});

test('countUniqueUnstartedFixtures returns 0 for an empty list', () => {
  assert.equal(countUniqueUnstartedFixtures([]), 0);
});
