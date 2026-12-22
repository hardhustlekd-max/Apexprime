import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KICKOFF_WINDOW_OPTIONS,
  getFixtureUtcDate,
  getKickoffWindowMinutes,
  matchesKickoffWindow,
  matchesResolvedDateFilter,
  normalizeKickoffWindowFilter,
  resolveDateFilter,
} from './dateUtils.js';

test('KICKOFF_WINDOW_OPTIONS covers ALL and 30m..24h presets in order', () => {
  assert.deepEqual(
    KICKOFF_WINDOW_OPTIONS.map((o) => ({ key: o.key, minutes: o.minutes })),
    [
      { key: 'ALL', minutes: null },
      { key: '30M', minutes: 30 },
      { key: '1H', minutes: 60 },
      { key: '2H', minutes: 120 },
      { key: '4H', minutes: 240 },
      { key: '6H', minutes: 360 },
      { key: '12H', minutes: 720 },
      { key: '24H', minutes: 1440 },
    ]
  );
});

test('normalizeKickoffWindowFilter and getKickoffWindowMinutes handle valid and invalid tokens', () => {
  assert.equal(normalizeKickoffWindowFilter('30m'), '30M');
  assert.equal(normalizeKickoffWindowFilter(' 4H '), '4H');
  assert.equal(normalizeKickoffWindowFilter('unknown'), 'ALL');
  assert.equal(normalizeKickoffWindowFilter(null), 'ALL');

  assert.equal(getKickoffWindowMinutes('ALL'), null);
  assert.equal(getKickoffWindowMinutes('30M'), 30);
  assert.equal(getKickoffWindowMinutes('1H'), 60);
  assert.equal(getKickoffWindowMinutes('2H'), 120);
  assert.equal(getKickoffWindowMinutes('4H'), 240);
  assert.equal(getKickoffWindowMinutes('6H'), 360);
  assert.equal(getKickoffWindowMinutes('12H'), 720);
  assert.equal(getKickoffWindowMinutes('24H'), 1440);
});

test('matchesKickoffWindow accurately checks exact boundaries and excludes started/non-timed matches', () => {
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0); // 2026-12-21T10:00:00Z

  const makeFixture = (kickOffTime: string, overrides: Record<string, any> = {}) => ({
    matchDate: '2026-12-21',
    kickOffTime,
    status: 'SCHEDULED',
    ...overrides,
  });

  // 15 mins ahead -> matches 30M..24H
  const in15m = makeFixture('10:15');
  assert.equal(matchesKickoffWindow(in15m, '30M', nowMs), true);
  assert.equal(matchesKickoffWindow(in15m, '1H', nowMs), true);

  // Exactly 30 mins ahead -> matches 30M boundary
  const in30m = makeFixture('10:30');
  assert.equal(matchesKickoffWindow(in30m, '30M', nowMs), true);
  assert.equal(matchesKickoffWindow(in30m, '1H', nowMs), true);

  // 31 mins ahead -> excluded from 30M, included in 1H
  const in31m = makeFixture('10:31');
  assert.equal(matchesKickoffWindow(in31m, '30M', nowMs), false);
  assert.equal(matchesKickoffWindow(in31m, '1H', nowMs), true);

  // 120m / 240m / 360m / 720m / 1440m progression
  const in3h = makeFixture('13:00');
  assert.equal(matchesKickoffWindow(in3h, '2H', nowMs), false);
  assert.equal(matchesKickoffWindow(in3h, '4H', nowMs), true);

  const in5h = makeFixture('15:00');
  assert.equal(matchesKickoffWindow(in5h, '4H', nowMs), false);
  assert.equal(matchesKickoffWindow(in5h, '6H', nowMs), true);

  const in10h = makeFixture('20:00');
  assert.equal(matchesKickoffWindow(in10h, '6H', nowMs), false);
  assert.equal(matchesKickoffWindow(in10h, '12H', nowMs), true);

  // Using timestamp across midnight within 24H
  const in18h = {
    matchDate: '2026-12-22',
    kickOffTime: '04:00',
    timestamp: Math.floor((nowMs + 18 * 3600_000) / 1000),
    status: 'SCHEDULED',
  };
  assert.equal(matchesKickoffWindow(in18h, '12H', nowMs), false);
  assert.equal(matchesKickoffWindow(in18h, '24H', nowMs), true);

  // Already started / kicking off right now / finished / postponed / TBD / empty time excluded when windowed
  assert.equal(matchesKickoffWindow(makeFixture('10:00'), '30M', nowMs), false);
  assert.equal(matchesKickoffWindow(makeFixture('09:50'), '30M', nowMs), false);
  assert.equal(matchesKickoffWindow(makeFixture('10:15', { status: 'LIVE' }), '30M', nowMs), false);
  assert.equal(matchesKickoffWindow(makeFixture('10:15', { status: 'POSTPONED' }), '30M', nowMs), false);
  assert.equal(matchesKickoffWindow(makeFixture('TBD'), '24H', nowMs), false);
  assert.equal(matchesKickoffWindow(makeFixture(''), '24H', nowMs), false);

  // ALL filter disables kickoff window filtering
  assert.equal(matchesKickoffWindow(makeFixture('TBD'), 'ALL', nowMs), true);
  assert.equal(matchesKickoffWindow(in18h, 'ALL', nowMs), true);
});

test('getFixtureUtcDate always returns canonical UTC date regardless of local timezone', () => {
  // 2026-12-22T23:30:00Z is Dec 23 in UTC+2/+3 and Dec 22 in UTC/UTC-8
  const lateUtcTs = Math.floor(Date.UTC(2026, 11, 22, 23, 30, 0) / 1000);
  assert.equal(
    getFixtureUtcDate({ matchDate: '2026-12-23', kickOffTime: '01:30', timestamp: lateUtcTs }),
    '2026-12-22'
  );

  // 2026-12-23T01:30:00Z is Dec 22 in UTC-8 (PST) and Dec 23 in UTC
  const earlyUtcTs = Math.floor(Date.UTC(2026, 11, 23, 1, 30, 0) / 1000);
  assert.equal(
    getFixtureUtcDate({ matchDate: '2026-12-22', kickOffTime: '17:30', timestamp: earlyUtcTs }),
    '2026-12-23'
  );

  // Falls back to normalized matchDate when timestamp and clock time are missing
  assert.equal(
    getFixtureUtcDate({ matchDate: '2026-12-24', kickOffTime: 'TBD' }),
    '2026-12-24'
  );
});

test('matchesResolvedDateFilter assigns a fixture to exactly one canonical UTC day and range', () => {
  const earlyUtcTs = Math.floor(Date.UTC(2026, 11, 23, 1, 30, 0) / 1000);
  const fixture = {
    matchDate: '2026-12-22', // stale local date from non-UTC source
    kickOffTime: '17:30',
    timestamp: earlyUtcTs,
  };

  assert.equal(matchesResolvedDateFilter(fixture, resolveDateFilter('2026-12-22')), false);
  assert.equal(matchesResolvedDateFilter(fixture, resolveDateFilter('2026-12-23')), true);
  assert.equal(
    matchesResolvedDateFilter(fixture, {
      kind: 'RANGE',
      canonicalKey: 'RANGE_TEST',
      startDate: '2026-12-20',
      endDate: '2026-12-22',
    }),
    false
  );
  assert.equal(
    matchesResolvedDateFilter(fixture, {
      kind: 'RANGE',
      canonicalKey: 'RANGE_TEST',
      startDate: '2026-12-23',
      endDate: '2026-12-24',
    }),
    true
  );
});
