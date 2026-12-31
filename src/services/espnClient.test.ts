import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ESPN_SCOREBOARD_LIMIT,
  EspnFetchError,
  calendarYearsForSeason,
  currentSeasonEndYear,
  currentSeasonStartYear,
  espnScoreboardUrl,
  espnStandingsUrl,
  fetchEspnJson,
  mapEspnTeamName,
  parseEspnScoreboard,
  parseEspnStandings,
} from './espnClient.js';
import { CANONICAL_LEAGUES } from '../core/canonicalLeagues.js';
import { ESPN_COVERED_LEAGUE_CODES, resolveEspnSlug } from '../core/espnLeagueSlugs.js';
import { getCurrentSeason } from '../core/dateUtils.js';

// FIXTURES ARE CONSTRUCTED, NOT CAPTURED LIVE: ESPN's domains
// (site.api.espn.com / sports.core.api.espn.com) are blocked by the
// browser policy in this environment, so no live ESPN response could be
// fetched. These payloads are built from the documented raw ESPN
// response structure (sportsdataverse ESPN reference, ESPN API skill
// response schemas, ActorStack measured guide): standings as
// children[].standings.entries[] with camelCase stats, scoreboard as
// events[].competitions[0].competitors[] with string scores and
// status.type.state pre/in/post. If ESPN changes shape, the parsers are
// defensive (bad rows are skipped, never thrown) and these tests pin the
// documented shape, not a live capture.

function espnTeam(id: string, displayName: string, shortName: string, abbr: string) {
  return { id, displayName, shortDisplayName: shortName, abbreviation: abbr };
}

function stats(pairs: Array<[string, number]>) {
  return pairs.map(([name, value]) => ({ name, value }));
}

const STANDINGS_GROUPED = {
  children: [
    {
      name: 'Premier League',
      abbreviation: 'ENG.1',
      standings: {
        entries: [
          {
            team: espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'),
            stats: stats([
              ['rank', 1],
              ['gamesPlayed', 20],
              ['wins', 15],
              ['losses', 2],
              ['ties', 3],
              ['pointsFor', 42],
              ['pointsAgainst', 15],
              ['pointDifferential', 27],
              ['points', 48],
            ]),
          },
          {
            team: espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'),
            stats: stats([
              ['rank', 2],
              ['gamesPlayed', 20],
              ['wins', 13],
              ['losses', 3],
              ['ties', 4],
              ['pointsFor', 38],
              ['pointsAgainst', 19],
              ['pointDifferential', 19],
              ['points', 43],
            ]),
          },
          {
            team: espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'),
            stats: stats([
              ['rank', 3],
              ['gamesPlayed', 20],
              ['wins', 12],
              ['losses', 4],
              ['ties', 4],
              ['pointsFor', 36],
              ['pointsAgainst', 20],
              ['pointDifferential', 16],
              ['points', 40],
            ]),
          },
        ],
      },
    },
  ],
};

const STANDINGS_FLAT = {
  standings: {
    entries: [
      {
        team: espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'),
        stats: stats([
          ['rank', 1],
          ['gamesPlayed', 1],
          ['wins', 1],
          ['losses', 0],
          ['ties', 0],
          ['pointsFor', 2],
          ['pointsAgainst', 0],
          ['pointDifferential', 2],
          ['points', 3],
        ]),
      },
    ],
  },
};

function scoreboardEvent(
  id: string,
  date: string,
  state: string,
  home: [string, string, string, string],
  away: [string, string, string, string],
  homeScore: string | number | null,
  awayScore: string | number | null
) {
  const [hid, hName, hShort, hAbbr] = home;
  const [aid, aName, aShort, aAbbr] = away;
  return {
    id,
    date,
    status: { type: { name: state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED', state, completed: state === 'post' } },
    competitions: [
      {
        date,
        status: { type: { name: state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED', state, completed: state === 'post' } },
        competitors: [
          { homeAway: 'home', score: homeScore, team: espnTeam(hid, hName, hShort, hAbbr) },
          { homeAway: 'away', score: awayScore, team: espnTeam(aid, aName, aShort, aAbbr) },
        ],
      },
    ],
  };
}

const ARSENAL: [string, string, string, string] = ['359', 'Arsenal', 'Arsenal', 'ARS'];
const MAN_UTD: [string, string, string, string] = ['363', 'Manchester United', 'Man Utd', 'MUN'];
const LIVERPOOL: [string, string, string, string] = ['364', 'Liverpool', 'Liverpool', 'LIV'];
const CHELSEA: [string, string, string, string] = ['365', 'Chelsea', 'Chelsea', 'CHE'];

const SCOREBOARD_2025 = {
  events: [
    // Finished, string scores (the soccer shape): counts.
    scoreboardEvent('704123', '2025-12-20T15:00:00Z', 'post', ARSENAL, MAN_UTD, '2', '1'),
    // Scheduled: ignored.
    scoreboardEvent('704124', '2025-12-21T15:00:00Z', 'pre', LIVERPOOL, CHELSEA, null, null),
    // Live: ignored.
    scoreboardEvent('704125', '2025-12-20T17:30:00Z', 'in', CHELSEA, ARSENAL, '1', '0'),
    // Finished but no scores: skipped, counted.
    scoreboardEvent('704126', '2025-12-19T15:00:00Z', 'post', LIVERPOOL, MAN_UTD, null, null),
    // Exact duplicate of the first event: deduped.
    scoreboardEvent('704123', '2025-12-20T15:00:00Z', 'post', ARSENAL, MAN_UTD, '2', '1'),
    // Finished in August: same season as December.
    scoreboardEvent('704127', '2025-08-10T15:00:00Z', 'post', CHELSEA, LIVERPOOL, 3, 0),
  ],
};

const SCOREBOARD_2026 = {
  events: [
    // Finished in March 2026: still the 2025/2026 season.
    scoreboardEvent('704200', '2026-03-01T15:00:00Z', 'post', MAN_UTD, CHELSEA, '0', '0'),
    // Finished in May 2025 would be 2024/2025 — not in this year's payload.
  ],
};

test('espn: standings URL uses /apis/v2/ and the season year', () => {
  assert.equal(espnStandingsUrl('eng.1', 2026), 'https://site.web.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026');
});

test('espn: scoreboard URL uses /apis/site/v2/ with limit and dates', () => {
  assert.equal(
    espnScoreboardUrl('eng.1', '2025'),
    `https://site.web.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?limit=${ESPN_SCOREBOARD_LIMIT}&dates=2025`
  );
});

test('espn: season helpers', () => {
  assert.deepEqual(calendarYearsForSeason('2025/2026'), [2025, 2026]);
  assert.deepEqual(calendarYearsForSeason('2026'), [currentSeasonEndYear()]);
  const endYear = Number.parseInt(getCurrentSeason().split('/')[1], 10);
  assert.equal(currentSeasonEndYear(), endYear);
});

test('espn: season start-year helper — the year the standings endpoint takes', () => {
  // ESPN numbers soccer seasons by the year they START (2026 = 2026-27);
  // the sync used to send the END year, which asked for a not-started
  // season and got every table rejected as 'no_played' (0 standings).
  // The July boundary (June -> previous season, July -> new season)
  // lives in getCurrentSeason(); the helper takes its first part, so
  // start + 1 is always the end year.
  const [startYear, endYear] = getCurrentSeason().split('/').map((y) => Number.parseInt(y, 10));
  assert.equal(currentSeasonStartYear(), startYear);
  assert.equal(currentSeasonStartYear(), endYear - 1);
  assert.equal(currentSeasonStartYear(), currentSeasonEndYear() - 1);
});

test('espn: parse grouped standings into LeagueStandingTable', () => {
  const { table, skippedReason } = parseEspnStandings(STANDINGS_GROUPED, {
    leagueCode: 'E0',
    leagueName: 'England: Premier League',
    country: 'England',
    season: '2025/2026',
    knownNames: ['Arsenal', 'Man Utd', 'Liverpool'],
  });
  assert.equal(skippedReason, undefined);
  assert.ok(table);
  assert.equal(table.leagueCode, 'E0');
  assert.equal(table.season, '2025/2026');
  assert.equal(table.source, 'ESPN');
  assert.equal(table.table.length, 3);
  assert.deepEqual(table.table.map((r) => r.rank), [1, 2, 3]);
  const arsenal = table.table[0];
  assert.equal(arsenal.teamName, 'Arsenal');
  assert.equal(arsenal.played, 20);
  assert.equal(arsenal.won, 15);
  assert.equal(arsenal.drawn, 3);
  assert.equal(arsenal.lost, 2);
  assert.equal(arsenal.goalsFor, 42);
  assert.equal(arsenal.goalsAgainst, 15);
  assert.equal(arsenal.goalDifference, 27);
  assert.equal(arsenal.points, 48);
  // ESPN 'Manchester United' maps onto the app's known 'Man Utd'.
  assert.equal(table.table[1].teamName, 'Man Utd');
});

test('espn: parse flat standings fallback', () => {
  const { table } = parseEspnStandings(STANDINGS_FLAT, {
    leagueCode: 'E0',
    leagueName: 'England: Premier League',
    season: '2025/2026',
  });
  assert.ok(table);
  assert.equal(table.table.length, 1);
  assert.equal(table.table[0].teamName, 'Arsenal');
  assert.equal(table.table[0].points, 3);
});

test('espn: standings with no entries / malformed payloads return null, never throw', () => {
  for (const bad of [null, undefined, 'nope', 42, {}, { children: [] }, { standings: { entries: [] } }]) {
    const { table } = parseEspnStandings(bad, { leagueCode: 'E0', leagueName: 'x', season: '2025/2026' });
    assert.equal(table, null);
  }
});

test('espn: standings where nobody has played yet is rejected (not-yet-started / wrong season)', () => {
  const notStarted = {
    children: [
      {
        name: 'Premier League',
        standings: {
          entries: [
            { team: espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'), stats: stats([['rank', 1], ['gamesPlayed', 0], ['wins', 0], ['losses', 0], ['ties', 0], ['points', 0]]) },
          ],
        },
      },
    ],
  };
  const { table, skippedReason } = parseEspnStandings(notStarted, { leagueCode: 'E0', leagueName: 'x', season: '2025/2026' });
  assert.equal(table, null);
  assert.equal(skippedReason, 'no_played');
});

test('espn: parse scoreboard — finished only, string scores, ftr, season, espn_<id>', () => {
  const { matches, skipped, hitLimit, espnTeamNames } = parseEspnScoreboard(SCOREBOARD_2025, {
    leagueCode: 'E0',
    leagueName: 'England: Premier League',
    knownNames: ['Arsenal', 'Man Utd', 'Liverpool', 'Chelsea'],
  });
  assert.equal(hitLimit, false);
  assert.equal(skipped, 1); // the finished event with no scores
  assert.equal(matches.length, 2); // Dec finished + Aug finished; scheduled/live/dup excluded
  const dec = matches.find((m) => m.id === 'espn_704123');
  assert.ok(dec);
  assert.equal(dec.div, 'E0');
  assert.equal(dec.matchDate, '2025-12-20');
  assert.equal(dec.season, '2025/2026');
  assert.equal(dec.homeTeam, 'Arsenal');
  assert.equal(dec.awayTeam, 'Man Utd'); // mapped onto the known name
  assert.equal(dec.fthg, 2);
  assert.equal(dec.ftag, 1);
  assert.equal(dec.ftr, 'H');
  const aug = matches.find((m) => m.id === 'espn_704127');
  assert.ok(aug);
  assert.equal(aug.season, '2025/2026');
  assert.equal(aug.fthg, 3);
  assert.equal(aug.ftr, 'H');
  // Raw ESPN names are returned pre-mapping for the mismatch guard.
  assert.ok(espnTeamNames?.includes('Manchester United'));
});

test('espn: parse scoreboard — 2026 events stay in the 2025/2026 season, draws map to D', () => {
  const { matches } = parseEspnScoreboard(SCOREBOARD_2026, { leagueCode: 'E0', leagueName: 'x', knownNames: ['Man Utd', 'Chelsea'] });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, 'espn_704200');
  assert.equal(matches[0].matchDate, '2026-03-01');
  assert.equal(matches[0].season, '2025/2026');
  assert.equal(matches[0].ftr, 'D');
  assert.equal(matches[0].homeTeam, 'Man Utd');
});

test('espn: parse scoreboard — malformed payloads return no matches, never throw', () => {
  for (const bad of [null, undefined, 'nope', {}, { events: 'nope' }, { events: [null, 42, {}] }]) {
    const { matches } = parseEspnScoreboard(bad, { leagueCode: 'E0', leagueName: 'x' });
    assert.equal(matches.length, 0);
  }
});

test('espn: team mapping — confident aliases map, weak ones stay verbatim, no cross-mapping', () => {
  assert.equal(mapEspnTeamName('Manchester United', ['Man Utd']), 'Man Utd');
  assert.equal(mapEspnTeamName('Man Utd', ['Manchester United']), 'Manchester United');
  assert.equal(mapEspnTeamName('Nottingham Forest', ['Nottm Forest']), 'Nottm Forest');
  assert.equal(mapEspnTeamName('Arsenal', ['Arsenal']), 'Arsenal');
  // Wolves (score 427) is below the 800 confident threshold: stays verbatim
  // rather than being renamed on a guess.
  assert.equal(mapEspnTeamName('Wolverhampton Wanderers', ['Wolves']), 'Wolverhampton Wanderers');
  // Man City must never map onto Man Utd.
  assert.equal(mapEspnTeamName('Manchester United', ['Man City']), 'Manchester United');
  assert.equal(mapEspnTeamName('Brighton & Hove Albion', ['Liverpool']), 'Brighton & Hove Albion');
});

test('espn: slug map — every mapped code is canonical, no duplicate slugs', () => {
  const canonical = new Set(CANONICAL_LEAGUES.map((l) => l.code));
  const slugs = new Set<string>();
  for (const code of ESPN_COVERED_LEAGUE_CODES) {
    assert.ok(canonical.has(code), `${code} is not a canonical league code`);
    const slug = resolveEspnSlug(code);
    assert.ok(slug, `${code} has no slug`);
    assert.ok(!slugs.has(slug), `duplicate ESPN slug ${slug}`);
    slugs.add(slug);
  }
  assert.equal(resolveEspnSlug('E0'), 'eng.1');
  assert.equal(resolveEspnSlug('e0'), 'eng.1'); // case-insensitive
  assert.equal(resolveEspnSlug('not_a_league'), null);
  assert.ok(ESPN_COVERED_LEAGUE_CODES.length < CANONICAL_LEAGUES.length, 'not every league is ESPN-covered');
});

test('espn: slug map covers the ESPN-served topMissingLeagues', () => {
  // From the completeness report's topMissingLeagues, these 13 have a
  // confident ESPN slug; the rest (World Club Friendlies, Saudi Div 2/3,
  // Algeria U20, Guadeloupe, Ethiopia Higher League, Italy Primavera,
  // Cyprus U19, Germany 2. Bundesliga Women, Italy Serie D, Israel Liga
  // Bet South, UAE Div 3, ...) do not and stay on Flashscore.
  const covered = [
    'south_america_copa_sudamericana',
    'brazil_campeonato_brasileiro_serie_a',
    'austria_second_league',
    'NL1',
    'serbia_superliga',
    'bulgaria_first_league',
    'UEL',
    'south_america_copa_libertadores',
    'austria_bundesliga',
    'slovakia_slovak_championship',
    'F1',
    'netherlands_eerste_divisie',
    'israel_premier_league',
  ];
  for (const code of covered) assert.ok(resolveEspnSlug(code), `${code} should resolve to an ESPN slug`);
  assert.equal(covered.length, 13);
});

// --- fetch error kinds (stubbed fetch, no network) ---

function stubResponse(status: number, body: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
  } as unknown as Response;
}

function stubFetchImpl(status: number, body: string, seen?: { headers?: Record<string, string> }) {
  return async (url: string, init?: RequestInit) => {
    if (seen) seen.headers = { ...(init?.headers as Record<string, string>) };
    return stubResponse(status, body);
  };
}

test('espn: fetch error kinds — 404/400/403/500/non-JSON/network', async () => {
  const cases: Array<[number, string, string]> = [
    [404, '{}', 'not_found'],
    [400, '{}', 'bad_request'],
    [403, '<html>blocked</html>', 'blocked'],
    [500, '{}', 'http'],
    [200, 'not json at all', 'invalid_json'],
  ];
  for (const [status, body, kind] of cases) {
    await assert.rejects(
      fetchEspnJson('https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026', {
        fetchImpl: stubFetchImpl(status, body),
      }),
      (err: any) => err instanceof EspnFetchError && err.kind === kind
    );
  }
  await assert.rejects(
    fetchEspnJson('https://example.invalid/', {
      fetchImpl: async () => {
        throw new Error('boom');
      },
    }),
    (err: any) => err instanceof EspnFetchError && err.kind === 'network'
  );
});

test('espn: fetch timeout aborts into a network error', async () => {
  await assert.rejects(
    fetchEspnJson('https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026', {
      timeoutMs: 5,
      // Never resolves on its own; rejects on abort like a real fetch.
      // The client's own timeout race must still win even if the fetch
      // implementation ignored the signal.
      fetchImpl: (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          });
        }) as Promise<Response>,
    }),
    (err: any) => err instanceof EspnFetchError && err.kind === 'network'
  );
});

test('espn: fetch sends curl/8.0 (Akamai refuses browser-shaped agents) and parses JSON regardless of content-type', async () => {
  const seen: { headers?: Record<string, string> } = {};
  const parsed = await fetchEspnJson('https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026', {
    fetchImpl: stubFetchImpl(200, '{"ok":true}', seen),
  });
  assert.deepEqual(parsed, { ok: true });
  assert.equal(seen.headers?.['User-Agent'], 'curl/8.0');
  assert.equal(seen.headers?.Accept, 'application/json, text/plain, */*');
});

test('espn: fetches go through the shared host limiter — same-host calls spaced >= 1s, 429 retried with backoff', async () => {
  // Wiring proof for the per-host pacing (hostRateLimiter): two sequential
  // ESPN calls must start >= ~1s apart, and a 429 must be retried by the
  // pacer (full-jitter backoff) instead of surfacing as an EspnFetchError.
  // Uses real time (~2-3s); the stub is a real Response so the pacer can
  // read headers.
  const url = 'https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026';
  const calls: number[] = [];
  const okImpl = async () => {
    calls.push(Date.now());
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await fetchEspnJson(url, { fetchImpl: okImpl });
  await fetchEspnJson(url, { fetchImpl: okImpl });
  assert.equal(calls.length, 2);
  assert.ok(
    calls[1]! - calls[0]! >= 900,
    `same-host ESPN calls spaced ${calls[1]! - calls[0]!}ms, expected >= ~1000ms`
  );

  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) return new Response('', { status: 429 });
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const parsed = await fetchEspnJson(url, { fetchImpl: flaky });
  assert.deepEqual(parsed, { ok: true });
  assert.equal(n, 2, '429 retried once by the pacer, then 200');
});

// --- host fallback: site.api.espn.com 403s server IPs since 2026-12-02 ---
// LIVE REPRODUCTION (2026-12-31): Full Sync reported "ESPN: 0 standings
// saved, 0 history matches (52 leagues)" with warn status. Since
// 2026-12-02 Akamai returns 403 Access Denied for EVERY request to
// site.api.espn.com from server/cloud IPs, with any User-Agent
// (sports-ntfy commit b837ec9d79, 2026-12-10; resenhazord2 PR #614,
// 2026-12-25 — "answers 403 to the core and edge IPs, with any
// User-Agent, since at least 2026-12-24. All 17 leagues failed at once";
// MenuScores issue #36, tested 2026-12-20), while the SAME paths on
// site.web.api.espn.com still serve identical JSON (200). The client must
// therefore build web-host URLs and fall back to the site host on 403.
// These tests FAIL against the site-host-only client.

function hostSplitStub(seen: string[]) {
  return async (url: string, _init?: RequestInit) => {
    seen.push(url);
    if (url.startsWith('https://site.web.api.espn.com/')) {
      return stubResponse(403, '<html>Access Denied</html>');
    }
    if (url.startsWith('https://site.api.espn.com/')) {
      return stubResponse(200, '{"ok":true}');
    }
    throw new Error(`unexpected ESPN host in ${url}`);
  };
}

test('espn: 403 on the web host falls back to the site host', async () => {
  const seen: string[] = [];
  const parsed = await fetchEspnJson(
    'https://site.web.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026',
    { fetchImpl: hostSplitStub(seen) }
  );
  assert.deepEqual(parsed, { ok: true });
  assert.equal(seen.length, 2);
  assert.ok(seen[0]!.startsWith('https://site.web.api.espn.com/'), 'web host tried first');
  assert.ok(seen[1]!.startsWith('https://site.api.espn.com/'), 'site host used as fallback');
});

test('espn: 403 on both hosts still surfaces blocked (no infinite fallback)', async () => {
  const seen: string[] = [];
  await assert.rejects(
    fetchEspnJson('https://site.web.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026', {
      fetchImpl: async (url: string) => {
        seen.push(url);
        return stubResponse(403, '<html>Access Denied</html>');
      },
    }),
    (err: any) => err instanceof EspnFetchError && err.kind === 'blocked'
  );
  assert.equal(seen.length, 2, 'exactly one fallback attempt, then the error surfaces');
});

test('espn: 404 on the web host does NOT fall back (league problem, not host problem)', async () => {
  const seen: string[] = [];
  await assert.rejects(
    fetchEspnJson('https://site.web.api.espn.com/apis/v2/sports/soccer/eng.1/standings?season=2026', {
      fetchImpl: async (url: string) => {
        seen.push(url);
        return stubResponse(404, '{}');
      },
    }),
    (err: any) => err instanceof EspnFetchError && err.kind === 'not_found'
  );
  assert.equal(seen.length, 1, 'a 404 is about the league, not the host — no second request');
});
