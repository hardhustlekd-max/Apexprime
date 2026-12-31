import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// REMOVE SYNC GATES (2026-12-31) — the Full Sync must no longer gate
// scraping on Melbet availability, truncate any scraping lane at a cap /
// budget / breaker / rotation / fresh-skip, or skip fetching odds because
// cached odds exist. These tests run the REAL merge helper, the REAL odds
// prefetch and the REAL ESPN sync against a fresh temp DB (pattern from
// oddsCap347.test.ts / espnSyncService.test.ts): DB_DIR is set BEFORE any
// app module is imported (imports below are dynamic, and node:test runs
// this file in its own process). No network: Melbet odds are stubbed on
// the service, ESPN fetch is fully stubbed.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported. LOW_MEMORY_MODE=1 reproduces Railway Free: the odds prefetch
// JSON concurrency cap is 2, its breaker trips after 8 consecutive
// failures, and the ESPN gated cap is 6 leagues per sync.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-remove-sync-gates-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  const syncJobService: any = await import('./syncJobService.js');
  const espnSvc: any = await import('./espnSyncService.js');
  enableScrapingManually();
  loaded = { db, melbetOddsService, syncJobService, espnSvc };
  return loaded;
}

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function makeOddsFixtures(prefix: string, n: number): any[] {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const gameId = 9001001 + i;
    out.push({
      id: `mb_${gameId}`,
      providerId: 'MELBET',
      league: 'E0',
      leagueName: 'Premier League',
      homeTeam: `Home ${prefix} ${i + 1}`,
      awayTeam: `Away ${prefix} ${i + 1}`,
      matchDate: dateStr(1 + (i % 4)),
      kickOffTime: `${15 + (i % 5)}:00`,
      timestamp: Math.floor(Date.parse(`${dateStr(1 + (i % 4))}T${15 + (i % 5)}:00:00Z`) / 1000),
      status: 'SCHEDULED',
    });
  }
  return out;
}

test('remove-gates: Full Sync universe is the Flashscore+Melbet union (no Melbet filtering)', async () => {
  const { syncJobService } = await loadApp();
  const merge = syncJobService.mergeFlashscoreAndMelbetUpcoming;
  assert.equal(
    typeof merge,
    'function',
    'mergeFlashscoreAndMelbetUpcoming must be exported from syncJobService'
  );
  const fsOnly = {
    id: 'fs_1',
    homeTeam: 'Tottenham',
    awayTeam: 'West Ham',
    matchDate: '2027-01-02',
    kickOffTime: '15:00',
    league: 'E0',
  };
  // Same teams + date as an mb_ row: the union dedupes, Melbet row wins.
  const fsDup = {
    id: 'fs_2',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    matchDate: '2027-01-02',
    kickOffTime: '15:00',
    league: 'E0',
  };
  const mbDup = {
    id: 'mb_9000001',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    matchDate: '2027-01-02',
    kickOffTime: '15:00',
    league: 'E0',
  };
  const mbOnly = {
    id: 'mb_9000002',
    homeTeam: 'Liverpool',
    awayTeam: 'Man City',
    matchDate: '2027-01-03',
    kickOffTime: '17:30',
    league: 'E0',
  };
  // Same teams as the collision, different date: a different fixture.
  const fsOtherDate = {
    id: 'fs_3',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    matchDate: '2027-01-05',
    kickOffTime: '15:00',
    league: 'E0',
  };
  const merged = merge([fsOnly, fsDup, fsOtherDate], [mbDup, mbOnly]);
  assert.equal(merged.length, 4, 'union must keep every distinct fixture');
  assert.ok(merged.some((f: any) => f.id === 'fs_1'), 'Flashscore-only fixture must survive (not on Melbet)');
  assert.ok(merged.some((f: any) => f.id === 'mb_9000001'), 'Melbet row must win the team+date collision');
  assert.ok(!merged.some((f: any) => f.id === 'fs_2'), 'losing duplicate must be dropped');
  assert.ok(merged.some((f: any) => f.id === 'mb_9000002'), 'Melbet-only fixture must survive');
  assert.ok(merged.some((f: any) => f.id === 'fs_3'), 'same teams on a different date must survive');
  assert.deepEqual(merge([], []), []);
  assert.deepEqual(
    merge([fsOnly], []).map((f: any) => f.id),
    ['fs_1'],
    'no Melbet slate must not drop Flashscore fixtures'
  );
});

test('remove-gates: ungated odds prefetch fetches FRESH odds even when fresh cached odds exist', async () => {
  const { db, melbetOddsService } = await loadApp();
  const N = 12;
  const stubOdds = {
    provider: 'MELBET',
    fetchedAt: new Date().toISOString(),
    homeOdds: 1.9,
    drawOdds: 3.5,
    awayOdds: 4.2,
    marketOddsByKey: { HOME_WIN: 1.9, DRAW: 3.5, AWAY_WIN: 4.2 },
  };
  const fixtures = makeOddsFixtures('ungated', N);
  const ids = fixtures.map((f: any) => f.id);
  let fetchCalls = 0;
  const origTopListing = (melbetOddsService as any).getTopListingGames.bind(melbetOddsService);
  const origFetchMatchOdds = melbetOddsService.fetchMatchOdds.bind(melbetOddsService);
  // No fast ingest: every fixture goes through fetchMatchOdds.
  (melbetOddsService as any).getTopListingGames = async () => [];
  melbetOddsService.fetchMatchOdds = async () => {
    fetchCalls++;
    return { ...stubOdds, fetchedAt: new Date().toISOString() };
  };
  try {
    // Seed the cache: first run stores fresh odds for all 12.
    const seeded = await melbetOddsService.prefetchOddsForUpcomingFixtures(fixtures, 0, 3, undefined, {
      skipPredictionSync: true,
      shouldStop: () => false,
    });
    assert.equal(seeded, N, 'seed run must store odds for all fixtures');
    assert.equal(db.getMelbetOddsFixtureIds(ids).size, N, 'seed run must cache odds for all fixtures');

    // Gated (default) run: fresh cached odds are skipped — the cache
    // shortcut still exists for other callers, it just must not bind
    // the Full Sync.
    fetchCalls = 0;
    const gated = await melbetOddsService.prefetchOddsForUpcomingFixtures(fixtures, 0, 3, undefined, {
      skipPredictionSync: true,
      shouldStop: () => false,
    });
    assert.equal(gated, 0, 'gated run must skip fixtures with fresh cached odds');
    assert.equal(fetchCalls, 0, 'gated run must not call fetchMatchOdds for cached fixtures');

    // Ungated (Full Sync) run: every fixture is fetched fresh despite
    // the cache.
    fetchCalls = 0;
    const ungated = await melbetOddsService.prefetchOddsForUpcomingFixtures(fixtures, 0, 3, undefined, {
      skipPredictionSync: true,
      shouldStop: () => false,
      ungated: true,
    });
    assert.equal(
      ungated,
      N,
      `ungated run must fetch odds for all ${N} fixtures despite fresh cached odds, but fetched ${ungated}`
    );
    assert.equal(
      fetchCalls,
      N,
      `ungated run must call fetchMatchOdds for every fixture (called ${fetchCalls})`
    );
  } finally {
    (melbetOddsService as any).getTopListingGames = origTopListing;
    melbetOddsService.fetchMatchOdds = origFetchMatchOdds;
  }
});

test('remove-gates: ungated odds prefetch attempts every fixture despite consecutive failures (no breaker)', async () => {
  const { melbetOddsService } = await loadApp();
  const N = 20;
  const fixtures = makeOddsFixtures('breaker', N);
  let attempts = 0;
  const origTopListing = (melbetOddsService as any).getTopListingGames.bind(melbetOddsService);
  const origFetchMatchOdds = melbetOddsService.fetchMatchOdds.bind(melbetOddsService);
  (melbetOddsService as any).getTopListingGames = async () => [];
  melbetOddsService.fetchMatchOdds = async () => {
    attempts++;
    throw new Error('stubbed melbet failure');
  };
  try {
    // Gated: the consecutive-failure breaker (8 in low-memory mode)
    // stops the lane well before all fixtures are attempted.
    attempts = 0;
    const gatedFetched = await melbetOddsService.prefetchOddsForUpcomingFixtures(fixtures, 0, 3, undefined, {
      skipPredictionSync: true,
      shouldStop: () => false,
    });
    assert.equal(gatedFetched, 0, 'all stubbed fetches fail, so nothing is fetched');
    assert.ok(
      attempts < N,
      `gated run must stop early on the breaker (attempted ${attempts}/${N})`
    );

    // Ungated (Full Sync): no breaker — every fixture is attempted even
    // though every fetch fails.
    attempts = 0;
    const ungatedFetched = await melbetOddsService.prefetchOddsForUpcomingFixtures(fixtures, 0, 3, undefined, {
      skipPredictionSync: true,
      shouldStop: () => false,
      ungated: true,
    });
    assert.equal(ungatedFetched, 0, 'all stubbed fetches fail, so nothing is fetched');
    assert.equal(
      attempts,
      N,
      `ungated run must attempt every fixture despite failures (attempted ${attempts}/${N})`
    );
  } finally {
    (melbetOddsService as any).getTopListingGames = origTopListing;
    melbetOddsService.fetchMatchOdds = origFetchMatchOdds;
  }
});

// --- ESPN ungated: stubbed fetch, real db + sync service ---
// The standings payload is the documented ESPN shape (espnSyncService
// test): three teams, no dates, so no season computation is needed.
// The scoreboard returns no events, so no history is inserted — the
// observable is which leagues are ATTEMPTED, not what lands.
function espnTeam(id: string, displayName: string, shortName: string, abbr: string) {
  return { id, displayName, shortDisplayName: shortName, abbreviation: abbr };
}
function espnStats(pairs: Array<[string, number]>) {
  return pairs.map(([name, value]) => ({ name, value }));
}
const STANDINGS_ANY = {
  children: [
    {
      name: 'Any League',
      standings: {
        entries: [
          {
            team: espnTeam('359', 'Arsenal', 'Arsenal', 'ARS'),
            stats: espnStats([['rank', 1], ['gamesPlayed', 20], ['wins', 15], ['losses', 2], ['ties', 3], ['pointsFor', 42], ['pointsAgainst', 15], ['pointDifferential', 27], ['points', 48]]),
          },
          {
            team: espnTeam('363', 'Manchester United', 'Man Utd', 'MUN'),
            stats: espnStats([['rank', 2], ['gamesPlayed', 20], ['wins', 13], ['losses', 3], ['ties', 4], ['pointsFor', 38], ['pointsAgainst', 19], ['pointDifferential', 19], ['points', 43]]),
          },
          {
            team: espnTeam('364', 'Liverpool', 'Liverpool', 'LIV'),
            stats: espnStats([['rank', 3], ['gamesPlayed', 20], ['wins', 12], ['losses', 4], ['ties', 4], ['pointsFor', 36], ['pointsAgainst', 20], ['pointDifferential', 16], ['points', 40]]),
          },
        ],
      },
    },
  ],
};

test('remove-gates: ESPN ungated mode attempts every slug league and ignores TTL fresh-skips', async () => {
  const { espnSvc } = await loadApp();
  const { CANONICAL_LEAGUES }: any = await import('../core/canonicalLeagues.js');
  const { resolveEspnSlug }: any = await import('../core/espnLeagueSlugs.js');
  const expectedAll = CANONICAL_LEAGUES.filter(
    (l: any) => !l.unpredictable && resolveEspnSlug(l.code)
  ).length;
  assert.ok(expectedAll > 10, `sanity: ${expectedAll} slug-mapped predictable leagues expected`);

  const fetchedSlugs = new Set<string>();
  const fetchImpl = async (url: string) => {
    const ok = (body: unknown) =>
      ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as unknown as Response;
    const m = /\/soccer\/([^/]+)\//.exec(url);
    if (url.includes('/standings')) {
      if (m) fetchedSlugs.add(decodeURIComponent(m[1]));
      return ok(STANDINGS_ANY);
    }
    if (url.includes('/scoreboard')) return ok({ events: [] });
    return { status: 404, ok: false, text: async () => '{}' } as unknown as Response;
  };

  // Gated (low-memory): at most 6 leagues per sync.
  fetchedSlugs.clear();
  const gated = await espnSvc.syncEspnLeagues({ upcoming: [], fetchImpl });
  assert.equal(gated.leaguesAttempted, 6, `gated ESPN sync must attempt 6 leagues (low-memory cap), got ${gated.leaguesAttempted}`);
  assert.equal(fetchedSlugs.size, 6, 'gated ESPN sync must fetch standings for 6 leagues');

  // Ungated (Full Sync): every slug-mapped league is attempted, including
  // the 6 just synced (their 24h standings TTL is ignored), and no
  // standings fetch is skipped as fresh.
  fetchedSlugs.clear();
  const ungated = await espnSvc.syncEspnLeagues({ upcoming: [], fetchImpl, ungated: true });
  assert.equal(
    ungated.leaguesAttempted,
    expectedAll,
    `ungated ESPN sync must attempt all ${expectedAll} slug leagues, got ${ungated.leaguesAttempted}`
  );
  assert.equal(
    fetchedSlugs.size,
    expectedAll,
    `ungated ESPN sync must fetch standings for all ${expectedAll} slug leagues, got ${fetchedSlugs.size}`
  );
  assert.equal(
    ungated.standingsSkippedFresh,
    0,
    'ungated ESPN sync must not skip any standings as fresh'
  );
  assert.equal(
    ungated.historySkippedFresh,
    0,
    'ungated ESPN sync must not skip any history as fresh'
  );
});

test('remove-gates: no Stage 4 budget helper remains (Full Sync predicts without a time budget)', async () => {
  const { syncJobService } = await loadApp();
  assert.equal(
    syncJobService.computeFullSyncStage4TimeoutMs,
    undefined,
    'computeFullSyncStage4TimeoutMs must not exist — Stage 4 has no budget any more'
  );
});
