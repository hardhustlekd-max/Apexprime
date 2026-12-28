import test from 'node:test';
import assert from 'node:assert/strict';
import { isExcludedLeague, isHardExcludedMatch, isUnsupportedMinorLeague } from './leagueMapper.js';
import { ScraperCircuitBreaker } from '../services/flashscoreScraperHelpers.js';

test('isUnsupportedMinorLeague uses word boundaries instead of substring matching', () => {
  // Real minor countries remain excluded
  assert.equal(isUnsupportedMinorLeague('mali_premiere', 'Mali: Premiere Division', 'Mali'), true);
  assert.equal(isUnsupportedMinorLeague('chad_league', 'Chad: Premier League', 'Chad'), true);
  assert.equal(isUnsupportedMinorLeague('laos_league', 'Laos: Premier League', 'Laos'), true);
  assert.equal(isUnsupportedMinorLeague('cuba_league', 'Cuba: Liga Nacional', 'Cuba'), true);

  // Unrelated names containing country substrings must NOT be excluded
  assert.equal(isUnsupportedMinorLeague('iran_pro_league', 'Iran: Pro League', 'Iran', 'Persepolis vs Chador Malu'), false);
  assert.equal(isUnsupportedMinorLeague('belgium_jupiler_league', 'Belgium: Jupiler League', 'Belgium', 'Malines'), false);
  assert.equal(isUnsupportedMinorLeague('greece_superleague', 'Greece: Super League', 'Greece', 'Nicolaos Cup'), false);
  assert.equal(isUnsupportedMinorLeague('argentina_primera', 'Argentina: Liga Profesional', 'Argentina', 'Cubas'), false);
  assert.equal(isUnsupportedMinorLeague('nigeria_npfl', 'Nigeria: NPFL', 'Nigeria'), false);
});

test('isExcludedLeague matches excluded country codes precisely without dropping unrelated prefixes', () => {
  // Explicitly excluded countries stay excluded
  assert.equal(isExcludedLeague('BRA', 'Serie A', 'Brazil'), true);
  assert.equal(isExcludedLeague('bra1', 'Campeonato Brasileiro', 'Brazil'), true);
  assert.equal(isExcludedLeague('brazil_serie_a', 'Brazil: Serie A', 'Brazil'), true);
  assert.equal(isExcludedLeague('lbr_league', 'Liberia: First Division', 'Liberia'), true);
  assert.equal(isExcludedLeague('cmr_elite', 'Cameroon: Elite One', 'Cameroon'), true);
  assert.equal(isExcludedLeague('irq_stars', 'Iraq: Stars League', 'Iraq'), true);

  // Unrelated codes/names starting with bra/lbr/cmr/irq must NOT be excluded
  assert.equal(isExcludedLeague('brabant_cup', 'Belgium: Brabant Cup', 'Belgium'), false);
  assert.equal(isExcludedLeague('braga_cup', 'Portugal: Braga Cup', 'Portugal'), false);
});

test('isHardExcludedMatch keeps real Melbet competitions while blocking fake and simulation matches', () => {
  // Real Melbet leagues that previously got dropped must remain allowed
  assert.equal(isHardExcludedMatch('gambia_1', 'Gambian Championship. 1st Division', 'Gambia', undefined, 'Gambian Championship. 1st Division', 'Bombada', 'Banjul Hawks'), false);
  assert.equal(isHardExcludedMatch('mali_premiere', 'Mali. Premiere Division', 'Mali', undefined, 'Mali. Premiere Division', 'Djoliba AC Bamako', 'AS Bakaridjan'), false);
  assert.equal(isHardExcludedMatch('chad_league', 'Chad. Premier League', 'Chad', undefined, 'Chad. Premier League', 'As DGSSIE', 'Fehra'), false);
  assert.equal(isHardExcludedMatch('isr_alef_south', 'Israel. Liga Alef. South', 'Israel', undefined, 'Israel. Liga Alef. South', 'Maccabi Ashdod', 'Hapoel Azor'), false);
  assert.equal(isHardExcludedMatch('irq_stars', 'Iraq. Stars League', 'Iraq', undefined, 'Iraq. Stars League', 'Al Shorta', 'Al Zawraa'), false);
  assert.equal(isHardExcludedMatch('bra_super', 'Brazilian Super Cup', 'Brazil', undefined, 'Brazilian Super Cup', 'Flamengo', 'Palmeiras'), false);
  assert.equal(isHardExcludedMatch('cmr_elite', 'Cameroon. Elite One', 'Cameroon', undefined, 'Cameroon. Elite One', 'Coton Sport', 'Canon Yaounde'), false);
  assert.equal(isHardExcludedMatch('dza_u20', 'Algeria Championship U20', 'Algeria', undefined, 'Algeria Championship U20', 'MC Alger U20', 'USM Alger U20'), false);

  // Genuine non-matches, placeholders, and virtual/esports leagues remain blocked
  assert.equal(isHardExcludedMatch('esoccer', 'Esoccer Battle Volta', 'World', undefined, 'Esoccer Battle Volta', 'Barcelona (x)', 'Real Madrid (y)'), true);
  assert.equal(isHardExcludedMatch('virtual', 'Virtual eComp. Premier League', 'World', undefined, 'Virtual eComp. Premier League', 'Arsenal', 'Chelsea'), true);
  assert.equal(isHardExcludedMatch('srl', 'Simulated Reality League', 'World', undefined, 'Simulated Reality League', 'Team A (SRL)', 'Team B (SRL)'), true);
  assert.equal(isHardExcludedMatch('epl', 'Premier League', 'England', undefined, 'Premier League', 'Home', 'Away'), true);
  assert.equal(isHardExcludedMatch('epl', 'Premier League', 'England', undefined, 'Premier League', 'Special Bets', 'Other'), true);
});

test('ScraperCircuitBreaker tolerates short transient failure bursts before opening', async () => {
  const breaker = new ScraperCircuitBreaker();
  for (let i = 0; i < 6; i++) {
    await assert.rejects(() =>
      breaker.execute(async () => {
        throw new Error('transient');
      })
    );
  }
  assert.equal(breaker.getStatus().state, 'CLOSED');

  for (let i = 0; i < 6; i++) {
    await assert.rejects(() =>
      breaker.execute(async () => {
        throw new Error('transient');
      })
    );
  }
  assert.equal(breaker.getStatus().state, 'OPEN');
});
