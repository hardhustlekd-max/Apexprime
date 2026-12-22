import test from 'node:test';
import assert from 'node:assert/strict';
import { isExcludedLeague, isUnsupportedMinorLeague } from './leagueMapper.js';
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
