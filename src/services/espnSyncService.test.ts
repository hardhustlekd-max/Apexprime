import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ESPN sync-service tests.
// Pure rotation/overlap tests run against the real module; the integration
// tests run the REAL db + sync service against a fresh temp DB (pattern
// from betslipReconcile.test.ts): DB_DIR is set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). No network: fetch is fully stubbed.
//
// Fixtures are CONSTRUCTED from the documented raw ESPN response
// structure (see espnClient.test.ts) — ESPN could not be fetched live
// from this environment.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-espn-sync-'));
process.env.DB_DIR = tmpDir;

async function loadApp() {
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const gate: any = await import('../core/scrapingGate.js');
  gate.enableScrapingManually();
  const svc: any = await import('./espnSyncService.js');
  return { sqliteDb: sqliteClient.sqliteDb, db, svc };
}

function mkTarget(code: string, missingStandings: boolean, archiveCount: number, upcomingCount: number) {
  return { code, name: code, country: '', espnSlug: 'x.1', missingStandings, archiveCount, upcomingCount };
}

test('espn sync: target ranking — standings-missing first, then thinnest archive, then most upcoming', async () => {
  const { svc } = await loadApp();
  const candidates = [
    mkTarget('A', false, 0, 100), // has standings: last, however thin/upcoming
    mkTarget('B', true, 49, 0), // missing, nearly full archive
    mkTarget('C', true, 0, 5), // missing, empty archive: first
    mkTarget('D', true, 0, 50), // missing, empty archive, more upcoming: before C
  ];
  const picked = svc.selectEspnTargets(candidates, null, 10);
  assert.deepEqual(picked.map((t: any) => t.code), ['D', 'C', 'B', 'A']);
  assert.deepEqual(svc.selectEspnTargets(candidates, null, 2).map((t: any) => t.code), ['D', 'C']);
  assert.deepEqual(svc.selectEspnTargets([], null, 10), []);
  assert.deepEqual(svc.selectEspnTargets(candidates, null, 0), []);
});

test('espn sync: rotation starts after the persisted cursor and wraps around', async () => {
  const { svc } = await loadApp();
  const candidates = [mkTarget('A', true, 0, 1), mkTarget('B', true, 0, 2), mkTarget('C', true, 0, 3)];
  // Ranked order is C, B, A (most upcoming first among missing+empty).
  assert.deepEqual(svc.selectEspnTargets(candidates, null, 10).map((t: any) => t.code), ['C', 'B', 'A']);
  // Cursor 'C' -> next slice starts at B and wraps to C.
  assert.deepEqual(svc.selectEspnTargets(candidates, 'C', 10).map((t: any) => t.code), ['B', 'A', 'C']);
  // Unknown cursor -> start from the top.
  assert.deepEqual(svc.selectEspnTargets(candidates, 'ZZZ', 2).map((t: any) => t.code), ['C', 'B']);
});

test('espn sync: team overlap fraction — mapped / partial / no-known-names', async () => {
  const { svc } = await loadApp();
  assert.equal(svc.espnTeamOverlapFraction(['Manchester United', 'Arsenal'], ['Man Utd', 'Arsenal']), 1);
  // Man Utd maps (950); Wolverhampton Wanderers does not map onto Wolves (427).
  assert.equal(svc.espnTeamOverlapFraction(['Manchester United', 'Wolverhampton Wanderers'], ['Man Utd', 'Wolves']), 0.5);
  assert.equal(svc.espnTeamOverlapFraction(['Manchester United'], ['Man City']), 0);
  assert.equal(svc.espnTeamOverlapFraction([], ['Arsenal']), 1);
  assert.equal(svc.espnTeamOverlapFraction(['Arsenal'], []), 1);
});

// --- Integration: real db, stubbed fetch ---

// Fixture dates must fall in the CURRENT season (getCurrentSeason():
// seasons start in July, so on 2026-12-31 the season is 2026/2027 and
// the scoreboard years are 2026 + 2027). Deriving them keeps the test
// valid when the season rolls over.
const { getCurrentSeason } = await import('../core/dateUtils.js');
const CURRENT_SEASON = getCurrentSeason();
const [SEASON_YEAR_1, SEASON_YEAR_2] = CURRENT_SEASON.split('/').map((y) => Number.parseInt(y, 10));

function espnTeam(id: string, displayName: string, shortName: string, abbr: string) {
  return { id, displayName, shortDisplayName: shortName, abbreviation: abbr };
}
function stats(pairs: Array<[string, number]>) {
  return pairs.map(([name, value]) => ({ name, value }));
}

const STANDINGS_E0 = {
  children: [
    {
      name: 'Premier League',
      standings: {
        entries: [
          {
            team: espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'),
            stats: stats([['rank', 1], ['gamesPlayed', 20], ['wins', 15], ['losses', 2], ['ties', 3], ['pointsFor', 42], ['pointsAgainst', 15], ['pointDifferential', 27], ['points', 48]]),
          },
          {
            team: espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'),
            stats: stats([['rank', 2], ['gamesPlayed', 20], ['wins', 13], ['losses', 3], ['ties', 4], ['pointsFor', 38], ['pointsAgainst', 19], ['pointDifferential', 19], ['points', 43]]),
          },
          {
            team: espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'),
            stats: stats([['rank', 3], ['gamesPlayed', 20], ['wins', 12], ['losses', 4], ['ties', 4], ['pointsFor', 36], ['pointsAgainst', 20], ['pointDifferential', 16], ['points', 40]]),
          },
        ],
      },
    },
  ],
};

function scoreboardEvent(id: string, date: string, state: string, home: any, away: any, homeScore: any, awayScore: any) {
  return {
    id,
    date,
    status: { type: { name: state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED', state, completed: state === 'post' } },
    competitions: [
      {
        date,
        status: { type: { name: state === 'post' ? 'STATUS_FINAL' : 'STATUS_SCHEDULED', state, completed: state === 'post' } },
        competitors: [
          { homeAway: 'home', score: homeScore, team: home },
          { homeAway: 'away', score: awayScore, team: away },
        ],
      },
    ],
  };
}

const SCOREBOARD_E0_2025 = {
  events: [
    scoreboardEvent('704123', `${SEASON_YEAR_1}-12-20T15:00:00Z`, 'post', espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'), espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'), '2', '1'),
    scoreboardEvent('704124', `${SEASON_YEAR_1}-12-21T15:00:00Z`, 'pre', espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'), espnTeam('365', 'Chelsea', 'Chelsea', 'CHE'), null, null),
    scoreboardEvent('704127', `${SEASON_YEAR_1}-08-10T15:00:00Z`, 'post', espnTeam('365', 'Chelsea', 'Chelsea', 'CHE'), espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'), 3, 0),
  ],
};

const SCOREBOARD_E0_2026 = {
  events: [scoreboardEvent('704200', `${SEASON_YEAR_2}-03-01T15:00:00Z`, 'post', espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'), espnTeam('365', 'Chelsea', 'Chelsea', 'CHE'), '0', '0')],
};

function stubFetchE0() {
  return async (url: string, _init?: RequestInit) => {
    const ok = (body: unknown) =>
      ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as unknown as Response;
    if (url.includes('/eng.1/standings')) return ok(STANDINGS_E0);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_1}`)) return ok(SCOREBOARD_E0_2025);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_2}`)) return ok(SCOREBOARD_E0_2026);
    return { status: 404, ok: false, text: async () => '{}' } as unknown as Response;
  };
}

const UPCOMING_E0 = [
  { league: 'E0', leagueName: 'England: Premier League', homeTeam: 'Arsenal', awayTeam: 'Man Utd' },
  { league: 'E0', leagueName: 'England: Premier League', homeTeam: 'Liverpool', awayTeam: 'Chelsea' },
];

test('espn sync: E0 standings + history land in the existing tables via the existing writers', async () => {
  const { sqliteDb, db, svc } = await loadApp();
  const res = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    maxLeaguesPerSync: 1,
    fetchImpl: stubFetchE0(),
  });
  assert.equal(res.leaguesAttempted, 1);
  assert.equal(res.standingsSaved, 1);
  assert.equal(res.historyInserted, 3); // 2 finished in season year 1 + 1 in year 2
  assert.deepEqual(res.errors, []);

  const standings = db.getLeagueStandings('E0');
  assert.ok(standings, 'standings table should exist after the sync');
  assert.equal(standings.source, 'ESPN');
  assert.equal(standings.table.length, 3);
  assert.equal(standings.table[1].teamName, 'Man Utd'); // ESPN name mapped onto the known name

  const histCount = sqliteDb.prepare("SELECT COUNT(*) AS c FROM historical_matches WHERE div = 'E0'").get() as { c: number };
  assert.equal(histCount.c, 3);
  const rows = sqliteDb
    .prepare("SELECT id, match_date, season, home_team, away_team, fthg, ftag, ftr FROM historical_matches WHERE div = 'E0' ORDER BY match_date")
    .all() as any[];
  assert.equal(rows[0].id, 'espn_704127');
  assert.equal(rows[0].season, CURRENT_SEASON);
  assert.equal(rows[0].ftr, 'H');
  assert.equal(rows[2].id, 'espn_704200');
  assert.equal(rows[2].ftr, 'D');

  // Rotation state persisted in app_settings (no new table).
  const state = svc.loadEspnSyncState();
  assert.ok(state.leagues['e0'].standingsAt);
  assert.ok(state.leagues['e0'].historyAt);
  assert.equal(state.leagues['e0'].historySeason, CURRENT_SEASON);
  assert.equal(state.cursor, 'E0');
});

test('espn sync: site host 403 + web host 200 still lands rows (live Akamai-block reproduction)', async () => {
  // LIVE REPRODUCTION (2026-12-31): Full Sync reported "ESPN: 0 standings
  // saved, 0 history matches (52 leagues)" with warn status. Since
  // 2026-12-02 Akamai 403s every request to site.api.espn.com from
  // server/cloud IPs (sports-ntfy b837ec9d79; resenhazord2 PR #614;
  // MenuScores #36), while the same paths on site.web.api.espn.com serve
  // identical JSON. This stub reproduces the live network split: the site
  // host 403s, the web host serves. Before the fix the client only ever
  // calls the site host, so 0 standings / 0 history land and errors is
  // non-empty — exactly the live symptom.
  // NOTE: this file's earlier E0 test already inserted the same three
  // espn_* history rows into the shared temp DB, and history insert
  // counts only NEW rows (dedupe by id). Delete them first so this run
  // must land them itself; the test re-inserts the same three rows,
  // leaving the DB as the E0 test left it.
  const { sqliteDb, db, svc } = await loadApp();
  sqliteDb.prepare("DELETE FROM historical_matches WHERE div = 'E0'").run();
  const fetchImpl = async (url: string, _init?: RequestInit) => {
    const ok = (body: unknown) =>
      ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as unknown as Response;
    if (url.startsWith('https://site.api.espn.com/')) {
      return { status: 403, ok: false, text: async () => '<html>Access Denied</html>' } as unknown as Response;
    }
    if (url.includes('/eng.1/standings')) return ok(STANDINGS_E0);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_1}`)) return ok(SCOREBOARD_E0_2025);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_2}`)) return ok(SCOREBOARD_E0_2026);
    return { status: 404, ok: false, text: async () => '{}' } as unknown as Response;
  };
  const res = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    maxLeaguesPerSync: 1,
    // Ungated, as Full Sync calls it — and because this file's earlier
    // E0 test already persisted fresh TTL state for e0 in the shared
    // temp DB, a gated run would skip the league as fresh.
    ungated: true,
    fetchImpl,
  });
  assert.equal(res.leaguesAttempted, 1);
  assert.equal(res.standingsSaved, 1);
  assert.equal(res.historyInserted, 3);
  assert.deepEqual(res.errors, []);
  const standings = db.getLeagueStandings('E0');
  assert.ok(standings, 'standings table should exist after the sync');
  assert.equal(standings.source, 'ESPN');
});

test('espn sync: second run within TTL skips fresh and inserts nothing (no hammering, no dupes)', async () => {
  const { sqliteDb, svc } = await loadApp();
  const res = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    maxLeaguesPerSync: 1,
    fetchImpl: stubFetchE0(),
  });
  assert.equal(res.leaguesAttempted, 1);
  assert.equal(res.standingsSkippedFresh, 1);
  assert.equal(res.historySkippedFresh, 1);
  assert.equal(res.standingsSaved, 0);
  assert.equal(res.historyInserted, 0);
  const histCount = sqliteDb.prepare("SELECT COUNT(*) AS c FROM historical_matches WHERE div = 'E0'").get() as { c: number };
  assert.equal(histCount.c, 3);
});

test('espn sync: 404 marks the league unavailable for 30 days and rotation skips it next sync', async () => {
  const { svc } = await loadApp();
  const fetch404 = async (_url: string, _init?: RequestInit) =>
    ({ status: 404, ok: false, text: async () => '{}' }) as unknown as Response;
  const upcomingD1 = [{ league: 'D1', leagueName: 'Germany: Bundesliga', homeTeam: 'Bayern Munich', awayTeam: 'Dortmund' }];
  const res = await svc.syncEspnLeagues({
    upcoming: upcomingD1,
    onlyLeagueCodes: new Set(['d1']),
    maxLeaguesPerSync: 1,
    fetchImpl: fetch404,
  });
  assert.equal(res.leaguesAttempted, 1);
  assert.equal(res.standingsSaved, 0);
  assert.equal(res.historyInserted, 0);
  assert.deepEqual(res.errors, []); // 404 is "not on ESPN", not an error
  const state = svc.loadEspnSyncState();
  const d1 = state.leagues['d1'];
  assert.ok(d1.unavailableUntil && d1.unavailableUntil > Date.now());
  assert.equal(d1.unavailableReason, 'not_on_espn');

  // Next sync: D1 is not even attempted.
  const res2 = await svc.syncEspnLeagues({
    upcoming: upcomingD1,
    onlyLeagueCodes: new Set(['d1']),
    maxLeaguesPerSync: 1,
    fetchImpl: fetch404,
  });
  assert.equal(res2.leaguesAttempted, 0);
  assert.ok(res2.skippedUnavailable >= 1);
});

// --- Season-year reproduction (2026-12-31) ---
//
// LIVE SYMPTOM: after the host fix (aea51eb) ESPN saved 9000+ history
// rows but still 0 standings. Root cause: the sync asks ESPN for the
// standings of the season END year (2027 for 2026/2027), but ESPN
// numbers soccer seasons by the year they START (2026 = 2026-27 —
// CleanedWeb ESPN League Standings API doc; ESPN MCP schema; ReefAPI
// ESPN docs). The 2027-28 table has not started, so every team has
// played 0 and parseEspnStandings rejects it with 'no_played'.
// This stub mimics ESPN: the START-year season returns the real table,
// any other season year returns a not-yet-started table (played 0).
const STANDINGS_E0_NOT_STARTED = {
  children: [
    {
      name: 'Premier League',
      standings: {
        entries: [
          {
            team: espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'),
            stats: stats([['rank', 1], ['gamesPlayed', 0], ['wins', 0], ['losses', 0], ['ties', 0], ['pointsFor', 0], ['pointsAgainst', 0], ['pointDifferential', 0], ['points', 0]]),
          },
          {
            team: espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'),
            stats: stats([['rank', 2], ['gamesPlayed', 0], ['wins', 0], ['losses', 0], ['ties', 0], ['pointsFor', 0], ['pointsAgainst', 0], ['pointDifferential', 0], ['points', 0]]),
          },
          {
            team: espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'),
            stats: stats([['rank', 3], ['gamesPlayed', 0], ['wins', 0], ['losses', 0], ['ties', 0], ['pointsFor', 0], ['pointsAgainst', 0], ['pointDifferential', 0], ['points', 0]]),
          },
        ],
      },
    },
  ],
};

test('espn sync: standings request uses the season START year (ESPN numbers soccer seasons by start year)', async () => {
  const { db, svc } = await loadApp();
  const requestedStandingsUrls: string[] = [];
  const fetchImpl = async (url: string, _init?: RequestInit) => {
    const ok = (body: unknown) =>
      ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as unknown as Response;
    if (url.includes('/eng.1/standings')) {
      requestedStandingsUrls.push(url);
      // ESPN serves the table for the season year it numbers the season
      // by (the START year); any other year answers a not-started table.
      if (url.includes(`season=${SEASON_YEAR_1}`)) return ok(STANDINGS_E0);
      return ok(STANDINGS_E0_NOT_STARTED);
    }
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_1}`)) return ok(SCOREBOARD_E0_2025);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_2}`)) return ok(SCOREBOARD_E0_2026);
    return { status: 404, ok: false, text: async () => '{}' } as unknown as Response;
  };
  const res = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    maxLeaguesPerSync: 1,
    // Ungated, as Full Sync calls it — and because this file's earlier
    // tests already persisted fresh TTL state for e0 in the shared
    // temp DB, a gated run would skip the league as fresh.
    ungated: true,
    fetchImpl,
  });
  assert.equal(requestedStandingsUrls.length, 1);
  assert.ok(
    requestedStandingsUrls[0].includes(`season=${SEASON_YEAR_1}`),
    `standings must be requested for the season START year ${SEASON_YEAR_1}, got ${requestedStandingsUrls[0]}`
  );
  assert.equal(res.leaguesAttempted, 1);
  assert.equal(res.standingsSaved, 1);
  const standings = db.getLeagueStandings('E0');
  assert.ok(standings, 'standings table should exist after the sync');
  assert.equal(standings.source, 'ESPN');
  assert.equal(standings.table.length, 3);
});
