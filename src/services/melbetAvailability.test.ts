import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Fixture } from '../core/types.js';
import {
  buildMelbetAvailabilitySnapshot,
  buildMelbetTeamDateKey,
  filterFixturesByMelbetAvailabilitySnapshot,
  isFixtureGatedOutBySnapshot,
  matchFixturesToMelbet,
  MelbetAvailabilitySnapshot,
} from './melbetAvailability.js';

function fsFixture(overrides: Partial<Fixture>): Fixture {
  return {
    id: 'fs_1',
    providerId: 'FLASHSCORE',
    league: 'england_premier_league',
    leagueName: 'Premier League',
    matchDate: '2026-12-31',
    kickOffTime: '17:30',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    status: 'SCHEDULED',
    ...overrides,
  } as Fixture;
}

function mbFixture(overrides: Partial<Fixture>): Fixture {
  return {
    id: 'mb_101',
    providerId: 'MELBET',
    league: 'england_premier_league',
    leagueName: 'Premier League',
    matchDate: '2026-12-31',
    kickOffTime: '17:30',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    status: 'SCHEDULED',
    ...overrides,
  } as Fixture;
}

describe('melbetAvailability matcher', () => {
  it('marks a Flashscore fixture available when Melbet lists the same teams on the same date', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const mb = mbFixture({ id: 'mb_101' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.availableFlashscore.length, 1);
    assert.equal(res.availableMelbet.length, 1);
    assert.equal(res.availableMelbet[0].id, 'mb_101');
    assert.equal(res.notAvailable.length, 0);
    assert.equal(res.fallbackUsed, false);
  });

  it('marks a Flashscore fixture not available when Melbet does not list it (skipped, still listed)', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const other = mbFixture({ id: 'mb_202', homeTeam: 'Liverpool', awayTeam: 'Man City' });
    const res = matchFixturesToMelbet([fs], [other], { melbetHealthy: true });
    assert.equal(res.availableFlashscore.length, 0);
    assert.equal(res.availableMelbet.length, 0);
    assert.equal(res.notAvailable.length, 1);
    assert.equal(res.notAvailable[0].id, 'fs_1');
  });

  it('does not match the same teams on a different date (two meetings in a week)', () => {
    const fs = fsFixture({ id: 'fs_1', matchDate: '2027-01-03' });
    const mb = mbFixture({ id: 'mb_101', matchDate: '2026-12-31' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.notAvailable.length, 1);
    assert.equal(res.availableMelbet.length, 0);
  });

  it('matches despite accents / case / punctuation differences in team names', () => {
    const fs = fsFixture({ id: 'fs_1', homeTeam: 'Atlético Madrid', awayTeam: 'Real Sociedad' });
    const mb = mbFixture({ id: 'mb_101', homeTeam: 'Atletico Madrid', awayTeam: 'Real Sociedad' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.availableFlashscore.length, 1);
    assert.equal(res.notAvailable.length, 0);
  });

  it('second pass: club suffixes and well-known abbreviations still match', () => {
    const fs = fsFixture({ id: 'fs_1', homeTeam: 'Real Madrid CF', awayTeam: 'Man Utd' });
    const mb = mbFixture({ id: 'mb_101', homeTeam: 'Real Madrid', awayTeam: 'Manchester United' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.availableFlashscore.length, 1);
    assert.equal(res.notAvailable.length, 0);
  });

  it('second pass: a match listed one UTC day later still matches (date boundary)', () => {
    const fs = fsFixture({ id: 'fs_1', matchDate: '2026-12-31', kickOffTime: '00:30' });
    const mb = mbFixture({ id: 'mb_101', matchDate: '2027-01-01', kickOffTime: '00:30' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.availableFlashscore.length, 1);
    assert.equal(res.notAvailable.length, 0);
  });

  it('records a miss reason: date_mismatch when the same teams are listed on another date', () => {
    const fs = fsFixture({ id: 'fs_1', matchDate: '2026-12-31' });
    const mb = mbFixture({ id: 'mb_101', matchDate: '2027-01-05' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.notAvailable.length, 1);
    assert.equal(res.missReasons['fs_1'], 'date_mismatch');
  });

  it('records a miss reason: name_variant when one team differs on the same date', () => {
    const fs = fsFixture({ id: 'fs_1', homeTeam: 'Arsenal', awayTeam: 'Chelsea FC' });
    const mb = mbFixture({ id: 'mb_101', homeTeam: 'Arsenal', awayTeam: 'Chelsea Town' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.notAvailable.length, 1);
    assert.equal(res.missReasons['fs_1'], 'name_variant');
  });

  it('records a miss reason: not_listed when nothing plausibly matches', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const mb = mbFixture({ id: 'mb_101', homeTeam: 'Liverpool', awayTeam: 'Man City' });
    const res = matchFixturesToMelbet([fs], [mb], { melbetHealthy: true });
    assert.equal(res.notAvailable.length, 1);
    assert.equal(res.missReasons['fs_1'], 'not_listed');
  });

  it('treats an mb_* fixture as available by id', () => {
    const mb = mbFixture({ id: 'mb_101' });
    const res = matchFixturesToMelbet([mb], [mb], { melbetHealthy: true });
    assert.equal(res.availableFlashscore.length, 1);
    assert.equal(res.notAvailable.length, 0);
  });

  it('deduplicates the Melbet side when two Flashscore rows match one Melbet game', () => {
    const fs1 = fsFixture({ id: 'fs_1' });
    const fs2 = fsFixture({ id: 'fs_2' });
    const mb = mbFixture({ id: 'mb_101' });
    const res = matchFixturesToMelbet([fs1, fs2], [mb], { melbetHealthy: true });
    assert.equal(res.availableMelbet.length, 1);
    assert.equal(res.availableFlashscore.length, 2);
  });

  it('falls back to all-available when the Melbet check itself is unhealthy', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const res = matchFixturesToMelbet([fs], [], { melbetHealthy: false });
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.availableFlashscore.length, 1);
    assert.equal(res.notAvailable.length, 0);
  });

  it('builds a snapshot that gates out the not-available fs_ row and a stale mb_ row for the same match', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const staleMb = mbFixture({ id: 'mb_999' });
    const res = matchFixturesToMelbet([fs], [], { melbetHealthy: true });
    const snap = buildMelbetAvailabilitySnapshot(res, 1);
    assert.equal(snap.melbetAvailableCount, 0);
    assert.equal(snap.melbetNotAvailableCount, 1);
    assert.deepEqual(snap.notAvailableIds, ['fs_1']);
    // Same teams+date as the not-available fixture: gated out even under its old mb_ id.
    assert.equal(isFixtureGatedOutBySnapshot(fs, snap), true);
    assert.equal(isFixtureGatedOutBySnapshot(staleMb, snap), true);
    // A different match is not gated out.
    const other = fsFixture({ id: 'fs_9', homeTeam: 'Liverpool', awayTeam: 'Man City' });
    assert.equal(isFixtureGatedOutBySnapshot(other, snap), false);
  });

  it('filterFixturesByMelbetAvailabilitySnapshot returns input unchanged for a stale snapshot', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const res = matchFixturesToMelbet([fs], [], { melbetHealthy: true });
    const snap: MelbetAvailabilitySnapshot = {
      ...buildMelbetAvailabilitySnapshot(res, 1),
      checkedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    };
    assert.deepEqual(filterFixturesByMelbetAvailabilitySnapshot([fs], snap), [fs]);
    const fresh: MelbetAvailabilitySnapshot = {
      ...buildMelbetAvailabilitySnapshot(res, 1),
      checkedAt: new Date().toISOString(),
    };
    assert.deepEqual(filterFixturesByMelbetAvailabilitySnapshot([fs], fresh), []);
  });

  it('filterFixturesByMelbetAvailabilitySnapshot never gates out a fixture the snapshot never saw', () => {
    const fs = fsFixture({ id: 'fs_1' });
    const res = matchFixturesToMelbet([fs], [], { melbetHealthy: true });
    const snap = buildMelbetAvailabilitySnapshot(res, 1);
    const brandNew = fsFixture({ id: 'fs_77', homeTeam: 'Newcastle', awayTeam: 'Leeds' });
    assert.deepEqual(filterFixturesByMelbetAvailabilitySnapshot([brandNew], snap), [brandNew]);
  });

  it('buildMelbetTeamDateKey is null without teams or date', () => {
    assert.equal(buildMelbetTeamDateKey('', 'Chelsea', '2026-12-31'), null);
    assert.equal(buildMelbetTeamDateKey('Arsenal', 'Chelsea', ''), null);
    assert.equal(
      buildMelbetTeamDateKey('Arsenal', 'Chelsea', '2026-12-31'),
      '2026-12-31::arsenal::chelsea'
    );
  });
});
