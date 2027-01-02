import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — GROUP 3 SAFE FRESHNESS (Q5 + Q4 + M3), 2027-01-02.
//
// Q5: ESPN standings (24h) / history (7d) TTLs are already in the code
// but ignored by `ungated: true` in Full Sync (espnSyncService.ts:
// the TTL fresh-skips and the 30-day unavailable guard are all gated
// on `!ungated`). Restoring them must skip a league whose ESPN data
// is fresh, re-fetch a stale one, and honour an unavailable mark —
// while the mismatch guard, circuit breaker and writers stay untouched.
//
// Q4: both Full Sync odds calls pass `ungated: true`, so
// `forceRefreshAll` is set and a fixture with fresh cached Melbet
// odds is re-fetched anyway (melbetOddsService.ts, prefetch
// candidate filter). The TTL tiers that would otherwise skip it are
// 30 min (<6h to kickoff), 2h (<24h), 6h (later)
// (getOddsTtlMsForFixture). Restore the skip for Full Sync only:
// skip the re-fetch ONLY when cached Melbet odds exist AND are within
// their kickoff-proximity TTL. Stale fixtures are still fetched.
//
// M3: Full Sync passes `skipFreshMs: 0` to syncAllCatalogStandings, so
// tables saved minutes earlier are re-fetched. Dirty-check instead:
// re-fetch only leagues with a finished match in historical_matches
// dated on/after the day the table was saved; leagues with no new
// finished matches keep their saved table. A league with no saved
// table, or with no finished-match record at all, is treated as dirty
// (fetched) — never skipped on missing data.
//
// These tests FAIL before the fix and PASS after it. Same stubbed-job
// harness as the Group 1/2 files (real temp DB, no live network).
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). LOW_MEMORY_MODE=1 reproduces Railway Free.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-fresh-q5q4m3-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  const svc: any = await import('./espnSyncService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  loaded = { sqliteClient, db, svc, melbetOddsService, flashscoreScraperService };
  return loaded;
}

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

// --- Q5 fixtures (constructed from the documented raw ESPN response
// structure — same shapes as espnSyncService.test.ts) ---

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
        competitors: [
          { homeAway: 'home', score: homeScore, team: home },
          { homeAway: 'away', score: awayScore, team: away },
        ],
      },
    ],
  };
}

const SCOREBOARD_E0_Y1 = {
  events: [
    scoreboardEvent('704123', `${SEASON_YEAR_1}-12-20T15:00:00Z`, 'post', espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'), espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'), '2', '1'),
    scoreboardEvent('704127', `${SEASON_YEAR_1}-08-10T15:00:00Z`, 'post', espnTeam('365', 'Chelsea', 'Chelsea', 'CHE'), espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'), 3, 0),
  ],
};
const SCOREBOARD_E0_Y2 = {
  events: [scoreboardEvent('704200', `${SEASON_YEAR_2}-03-01T15:00:00Z`, 'post', espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'), espnTeam('365', 'Chelsea', 'Chelsea', 'CHE'), '0', '0')],
};

function stubFetchE0() {
  return async (url: string, _init?: RequestInit) => {
    const ok = (body: unknown) =>
      ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as unknown as Response;
    if (url.includes('/eng.1/standings')) return ok(STANDINGS_E0);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_1}`)) return ok(SCOREBOARD_E0_Y1);
    if (url.includes('/eng.1/scoreboard') && url.includes(`dates=${SEASON_YEAR_2}`)) return ok(SCOREBOARD_E0_Y2);
    return { status: 404, ok: false, text: async () => '{}' } as unknown as Response;
  };
}

function countingFetch(base: (url: string, init?: RequestInit) => Promise<unknown>, counts: { total: number; standings: number; scoreboard: number }) {
  return async (url: string, init?: RequestInit) => {
    counts.total++;
    if (url.includes('/standings')) counts.standings++;
    if (url.includes('/scoreboard')) counts.scoreboard++;
    return base(url, init);
  };
}

const UPCOMING_E0 = [
  { league: 'E0', leagueName: 'England: Premier League', homeTeam: 'Arsenal', awayTeam: 'Man Utd' },
  { league: 'E0', leagueName: 'England: Premier League', homeTeam: 'Liverpool', awayTeam: 'Chelsea' },
];

test('Q5: ungated + honorFreshness skips a league whose ESPN standings/history are fresh (0 requests)', async () => {
  const { svc } = await loadApp();
  // First run (plain ungated, as Full Sync does today) persists fresh
  // TTL state for E0.
  const first = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    ungated: true,
    fetchImpl: stubFetchE0(),
  });
  assert.equal(first.leaguesAttempted, 1);
  assert.equal(first.standingsSaved, 1);
  assert.equal(first.historyInserted, 3);

  // Second run minutes later, Full Sync shape (ungated) but with the
  // freshness rule restored: nothing to fetch, no requests at all.
  const counts = { total: 0, standings: 0, scoreboard: 0 };
  const second = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    ungated: true,
    honorFreshness: true,
    fetchImpl: countingFetch(stubFetchE0(), counts),
  });
  // OLD code: honorFreshness is ignored, the league is re-fetched
  // (3 requests: 1 standings + 2 scoreboard) — this assertion fails.
  assert.equal(counts.total, 0, `expected 0 ESPN requests for a fresh league, got ${counts.total}`);
  assert.equal(second.leaguesAttempted, 1);
  assert.equal(second.standingsSkippedFresh, 1);
  assert.equal(second.historySkippedFresh, 1);
  assert.equal(second.standingsSaved, 0);
  assert.equal(second.historyInserted, 0);
});

test('Q5: ungated + honorFreshness re-fetches a league whose ESPN TTLs have expired', async () => {
  const { db, svc } = await loadApp();
  // Age the persisted state past both TTLs (standings 24h, history 7d).
  const state = svc.loadEspnSyncState();
  state.leagues['e0'].standingsAt = Date.now() - 25 * HOUR_MS;
  state.leagues['e0'].historyAt = Date.now() - 8 * DAY_MS;
  svc.saveEspnSyncState(state);

  const counts = { total: 0, standings: 0, scoreboard: 0 };
  const res = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    ungated: true,
    honorFreshness: true,
    fetchImpl: countingFetch(stubFetchE0(), counts),
  });
  assert.equal(res.leaguesAttempted, 1);
  assert.ok(counts.standings >= 1, `stale standings must be re-fetched, got ${counts.standings} standings requests`);
  assert.ok(counts.scoreboard >= 1, `stale history must be re-fetched, got ${counts.scoreboard} scoreboard requests`);
  assert.equal(res.standingsSaved, 1);
  assert.equal(res.standingsSkippedFresh, 0);
  assert.equal(res.historySkippedFresh, 0);
  // Stored counts unchanged: the table is still there, history rows
  // deduped (3 rows, same as after the first run).
  const standings = db.getLeagueStandings('E0');
  assert.ok(standings, 'standings table should still exist after the stale re-fetch');
  assert.equal(standings.table.length, 3);
});

test('Q5: ungated + honorFreshness honours an unavailable mark; plain ungated still attempts it', async () => {
  const { svc } = await loadApp();
  const fetch404 = async (_url: string, _init?: RequestInit) =>
    ({ status: 404, ok: false, text: async () => '{}' }) as unknown as Response;
  const state = svc.loadEspnSyncState();
  state.leagues['e0'].unavailableUntil = Date.now() + 30 * DAY_MS;
  state.leagues['e0'].unavailableReason = 'not_on_espn';
  svc.saveEspnSyncState(state);

  // Control — plain ungated (today's Full Sync behaviour): the mark is
  // ignored and the league is attempted.
  const controlCounts = { total: 0, standings: 0, scoreboard: 0 };
  const control = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    ungated: true,
    fetchImpl: countingFetch(fetch404, controlCounts),
  });
  assert.equal(control.leaguesAttempted, 1);
  assert.ok(controlCounts.total > 0, 'plain ungated must still attempt an unavailable league');

  // With the freshness rule restored: not even attempted, no requests.
  const counts = { total: 0, standings: 0, scoreboard: 0 };
  const res = await svc.syncEspnLeagues({
    upcoming: UPCOMING_E0,
    onlyLeagueCodes: new Set(['e0']),
    ungated: true,
    honorFreshness: true,
    fetchImpl: countingFetch(fetch404, counts),
  });
  // OLD code: honorFreshness is ignored, the league is attempted and
  // fetched — these assertions fail.
  assert.equal(counts.total, 0, `expected 0 ESPN requests for an unavailable league, got ${counts.total}`);
  assert.equal(res.leaguesAttempted, 0);
  assert.ok(res.skippedUnavailable >= 1);
});

// --- Q4 ---

function q4Fixture(id: string, home: string, away: string): any {
  const d = dateStr(2);
  return {
    id,
    flashscoreId: id,
    homeTeam: home,
    awayTeam: away,
    matchDate: d,
    kickOffTime: '18:00',
    timestamp: Math.floor(Date.parse(`${d}T18:00:00.000Z`) / 1000),
    league: 'E0',
    leagueName: 'Premier League',
    stage: 'Premier League',
    status: 'SCHEDULED',
  };
}

function q4Odds(oddsUpdatedAt: string): any {
  return {
    provider: 'MELBET',
    homeOdds: 1.8,
    drawOdds: 3.6,
    awayOdds: 4.5,
    over25Odds: 1.9,
    marketOddsByKey: { '1X2_1': 1.8, '1X2_X': 3.6, '1X2_2': 4.5 },
    oddsUpdatedAt,
    fetchedAt: oddsUpdatedAt,
  };
}

test('Q4: ungated + honorOddsTtl skips a fixture with fresh cached odds, fetches a stale one', async () => {
  const { sqliteClient, db, melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 10 * HOUR_MS).toISOString();

  // Fresh: saved just now; kickoff in 2 days -> 6h TTL -> within TTL.
  db.saveMatchOddsBatch([{ fixtureId: 'q4_fresh_1', odds: q4Odds(nowIso) }]);
  // Stale: cached 10h ago; kickoff in 2 days -> 6h TTL -> expired.
  const staleJson = JSON.stringify(q4Odds(staleIso));
  sqliteClient.sqliteDb
    .prepare('INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at) VALUES (?, ?, ?)')
    .run('q4_stale_1', staleJson, staleIso);

  const origTop = svc.getTopListingGames;
  const origFetch = svc.fetchMatchOdds;
  const fetchCalls: string[] = [];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchCalls.push(matchId);
    return null;
  };
  try {
    const fresh = q4Fixture('q4_fresh_1', 'Alpha FC', 'Beta United');
    const stale = q4Fixture('q4_stale_1', 'Gamma Town', 'Delta City');
    const fetched = await svc.prefetchOddsForUpcomingFixtures(
      [fresh, stale],
      0,
      6,
      undefined,
      { ungated: true, honorOddsTtl: true, skipPredictionSync: true }
    );
    // OLD code: honorOddsTtl is ignored, forceRefreshAll stays set, so
    // BOTH fixtures are fetched — this assertion fails.
    assert.deepEqual(fetchCalls, ['q4_stale_1'], `only the stale fixture may be fetched, got ${JSON.stringify(fetchCalls)}`);
    assert.equal(fetched, 0, 'stubbed fetches return null, so nothing new is captured');
    // Stored counts unchanged: the fresh fixture's odds are still
    // present (skipped because already current, not because dropped).
    const stillCached = db.getMatchOddsCache('q4_fresh_1');
    assert.ok(stillCached, 'fresh cached odds must still be present after the skip');
    assert.equal(stillCached.homeOdds, 1.8);
    const staleCached = db.getMatchOddsCache('q4_stale_1');
    assert.ok(staleCached, 'stale cached odds must still be present (attempted, stub returned nothing)');
  } finally {
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetch;
  }
});

test('Q4: plain ungated (no honorOddsTtl) still re-fetches a fresh fixture — the old behaviour', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  const origTop = svc.getTopListingGames;
  const origFetch = svc.fetchMatchOdds;
  const fetchCalls: string[] = [];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchCalls.push(matchId);
    return null;
  };
  try {
    const fresh = q4Fixture('q4_fresh_1', 'Alpha FC', 'Beta United');
    await svc.prefetchOddsForUpcomingFixtures(
      [fresh],
      0,
      6,
      undefined,
      { ungated: true, skipPredictionSync: true }
    );
    assert.deepEqual(fetchCalls, ['q4_fresh_1'], 'without honorOddsTtl, ungated must re-fetch even fresh odds');
  } finally {
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetch;
  }
});

// --- M3 ---

const M3_CODES = ['m3_clean', 'm3_dirty', 'm3_nosaved'] as const;

function seedM3Leagues(db: any) {
  const nowMs = Date.now();
  // Registry rows with tournament IDs (direct standings targets) and a
  // saved table 2h ago for clean + dirty; nosaved has no table.
  db.upsertLeagueRegistryBatch(
    M3_CODES.map((code) => ({
      leagueKey: code,
      leagueCode: code,
      leagueName: `Testland: M3 ${code} League`,
      country: 'Testland',
      flashscoreTournamentId: `tid_${code}`,
      flashscoreStageId: `sid_${code}`,
      standingsTeamsCount: code === 'm3_nosaved' ? 0 : 20,
      ...(code === 'm3_nosaved'
        ? {}
        : { lastStandingsSyncedAt: new Date(nowMs - 2 * HOUR_MS).toISOString() }),
    }))
  );
  // Upcoming fixtures so all three leagues are standings targets.
  db.saveUpcomingFixturesSync(
    M3_CODES.map((code, i) => {
      const d = dateStr(2);
      return {
        id: `m3_fix_${code}`,
        homeTeam: `M3 Home ${i}`,
        awayTeam: `M3 Away ${i}`,
        matchDate: d,
        kickOffTime: '18:00',
        timestamp: Math.floor(Date.parse(`${d}T18:00:00.000Z`) / 1000),
        league: code,
        leagueName: `Testland: M3 ${code} League`,
        status: 'SCHEDULED',
      };
    })
  );
  // Finished matches in historical_matches (the dirty-check source):
  // clean's latest finished match is 3 days ago (before the save),
  // dirty's finished TODAY (after the save), nosaved has none.
  db.insertHistoricalMatches([
    { id: 'm3_hist_clean_1', div: 'm3_clean', leagueName: 'M3 clean League', season: CURRENT_SEASON, matchDate: dateStr(-3), homeTeam: 'M3 Home A', awayTeam: 'M3 Away A', fthg: 2, ftag: 1, ftr: 'H' },
    { id: 'm3_hist_dirty_1', div: 'm3_dirty', leagueName: 'M3 dirty League', season: CURRENT_SEASON, matchDate: dateStr(0), homeTeam: 'M3 Home B', awayTeam: 'M3 Away B', fthg: 0, ftag: 0, ftr: 'D' },
  ]);
}

test('M3: without the dirty-check (skipFreshMs 0) every league table is re-fetched — the old behaviour', async () => {
  const { db, melbetOddsService, flashscoreScraperService } = await loadApp();
  seedM3Leagues(db);
  const melbet: any = melbetOddsService;
  const fsSvc: any = flashscoreScraperService;
  const origLoaded = melbet.hasActiveMelbetLeaguesLoaded;
  const origCached = melbet.getCachedMelbetLeagues;
  const origFetch = fsSvc.fetchAndSaveLeagueStandings;
  const fetchCalls: string[] = [];
  melbet.hasActiveMelbetLeaguesLoaded = () => true;
  melbet.getCachedMelbetLeagues = () => [];
  fsSvc.fetchAndSaveLeagueStandings = async (target: any) => {
    const code = String(target?.leagueCode || target || '').toLowerCase();
    fetchCalls.push(code);
    return { table: [{ teamName: 'M3 Home 0', played: 1, points: 3 }] } as any;
  };
  try {
    const res = await fsSvc.syncAllCatalogStandings(undefined, {
      skipFreshMs: 0,
      noRotation: true,
      disableCircuitBreaker: true,
      onlyLeagueCodes: new Set([...M3_CODES]),
    });
    assert.deepEqual([...fetchCalls].sort(), [...M3_CODES].sort(), 'skipFreshMs 0 must attempt every league');
    assert.equal(res.savedCount, 3);
    assert.equal(res.skippedFresh || 0, 0);
  } finally {
    melbet.hasActiveMelbetLeaguesLoaded = origLoaded;
    melbet.getCachedMelbetLeagues = origCached;
    fsSvc.fetchAndSaveLeagueStandings = origFetch;
  }
});

test('M3: dirty-check keeps a league with no finished matches since its table was saved, re-fetches the rest', async () => {
  const { db, melbetOddsService, flashscoreScraperService } = await loadApp();
  const melbet: any = melbetOddsService;
  const fsSvc: any = flashscoreScraperService;
  const origLoaded = melbet.hasActiveMelbetLeaguesLoaded;
  const origCached = melbet.getCachedMelbetLeagues;
  const origFetch = fsSvc.fetchAndSaveLeagueStandings;
  const fetchCalls: string[] = [];
  melbet.hasActiveMelbetLeaguesLoaded = () => true;
  melbet.getCachedMelbetLeagues = () => [];
  fsSvc.fetchAndSaveLeagueStandings = async (target: any) => {
    const code = String(target?.leagueCode || target || '').toLowerCase();
    fetchCalls.push(code);
    return { table: [{ teamName: 'M3 Home 0', played: 1, points: 3 }] } as any;
  };
  try {
    const res = await fsSvc.syncAllCatalogStandings(undefined, {
      skipFreshMs: 0,
      dirtyCheckStandings: true,
      noRotation: true,
      disableCircuitBreaker: true,
      onlyLeagueCodes: new Set([...M3_CODES]),
    });
    // OLD code: dirtyCheckStandings is ignored, all three leagues are
    // re-fetched — these assertions fail.
    assert.deepEqual(
      [...fetchCalls].sort(),
      ['m3_dirty', 'm3_nosaved'].sort(),
      `only dirty + never-saved leagues may be re-fetched, got ${JSON.stringify(fetchCalls)}`
    );
    assert.equal(res.savedCount, 2, 'two tables re-fetched and saved');
    assert.equal(res.skippedFresh, 1, 'the clean league is counted as fresh-skipped');
    assert.equal(res.totalAttempted, 2);
    // Stored counts unchanged for the kept league: its registry row
    // still records the saved table (nothing was dropped).
    const kept = db.getLeagueRegistryByCode('m3_clean');
    assert.ok(kept, 'clean league registry row must still exist');
    assert.equal(kept.standingsTeamsCount, 20);
    assert.ok(kept.lastStandingsSyncedAt, 'clean league must still record its saved table');
  } finally {
    melbet.hasActiveMelbetLeaguesLoaded = origLoaded;
    melbet.getCachedMelbetLeagues = origCached;
    fsSvc.fetchAndSaveLeagueStandings = origFetch;
  }
});
