import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — U1 MELBET VZIP HARVEST (2027-01-02).
//
// GO verdict: FULL_SYNC_U1_PROBE.md — champs-scoped Get1x2_VZip covers
// the Full Sync universe (194/194 real games vs ChampZip ground truth,
// E+AE on 100% of real games), so one bulk request per championship
// (~175 req, ~2-3 min pacing) replaces the ~3,000-request per-fixture
// odds lane. Design B1: MELBET_BULK_ENDPOINTS.md §5.
//
// These tests FAIL before the fix and PASS after it. Same stubbed-job
// harness as the Group 1-3 files (real temp DB, no live network).
// Stubbed VZip payloads are built from the probe's documented shape:
// real games with E+AE, TG prop subgames with E: [], Home vs Away
// placeholders.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). LOW_MEMORY_MODE=1 reproduces Railway Free.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-u1-vzip-'));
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
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { createSyncCounters }: any = await import('./syncCounters.js');
  loaded = { sqliteClient, db, melbetOddsService, createSyncCounters };
  return loaded;
}

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const HOUR_MS = 3600_000;

function u1Fixture(id: string, home: string, away: string, league: string, leagueName: string, offsetDays: number, kickOff = '18:00'): any {
  const d = dateStr(offsetDays);
  return {
    id,
    flashscoreId: id,
    homeTeam: home,
    awayTeam: away,
    matchDate: d,
    kickOffTime: kickOff,
    timestamp: Math.floor(Date.parse(`${d}T${kickOff}:00.000Z`) / 1000),
    league,
    leagueName,
    stage: leagueName,
    status: 'SCHEDULED',
  };
}

function kickoffSec(offsetDays: number, kickOff = '18:00'): number {
  const d = dateStr(offsetDays);
  return Math.floor(Date.parse(`${d}T${kickOff}:00.000Z`) / 1000);
}

// --- Probe-shaped VZip payloads ---

// Main-market E events for one real game (Arsenal vs Man Utd).
function plE(): any[] {
  return [
    { T: 1, C: 2.1, G: 1 }, { T: 2, C: 3.4, G: 1 }, { T: 3, C: 3.8, G: 1 },
    { T: 4, C: 1.35, G: 8 }, { T: 5, C: 1.25, G: 8 }, { T: 6, C: 1.9, G: 8 },
    { T: 7, P: -1.5, C: 2.6, G: 2 }, { T: 8, P: -1.5, C: 2.7, G: 2 },
    { T: 9, P: 1.5, C: 1.3, G: 17 }, { T: 9, P: 2.5, C: 1.9, G: 17 }, { T: 9, P: 3.5, C: 3.1, G: 17 },
    { T: 10, P: 1.5, C: 3.3, G: 17 }, { T: 10, P: 2.5, C: 1.95, G: 17 }, { T: 10, P: 3.5, C: 1.4, G: 17 },
    { T: 180, C: 1.95, G: 19 }, { T: 181, C: 1.85, G: 19 },
    { T: 11, P: 1.5, C: 1.75, G: 15 }, { T: 11, P: 2.5, C: 2.9, G: 15 },
    { T: 12, P: 0.5, C: 1.3, G: 15 }, { T: 12, P: 1.5, C: 1.6, G: 15 }, { T: 12, P: 2.5, C: 2.2, G: 15 },
    { T: 13, P: 1.5, C: 1.8, G: 62 }, { T: 13, P: 2.5, C: 3.0, G: 62 },
    { T: 14, P: 0.5, C: 1.25, G: 62 }, { T: 14, P: 1.5, C: 1.55, G: 62 }, { T: 14, P: 2.5, C: 2.1, G: 62 },
  ];
}

// Alternate-lines AE: DNB at P=0 and OVER/UNDER 4.5 live ONLY here,
// plus an OVER_25 line that conflicts with E (E must win: 1.9, not 1.8).
function plAE(): any[] {
  return [
    { G: 2, ME: [{ T: 7, P: 0, C: 1.65 }, { T: 8, P: 0, C: 2.1 }] },
    { G: 17, ME: [{ T: 9, P: 4.5, C: 3.2 }, { T: 10, P: 4.5, C: 1.35 }, { T: 9, P: 2.5, C: 1.8 }] },
  ];
}

function plRealGame(): any {
  return {
    I: 780594648,
    O1: 'Arsenal', O1E: 'Arsenal', O2: 'Man Utd', O2E: 'Manchester United',
    L: 'England. Premier League', LE: 'England. Premier League', CN: 'England',
    S: kickoffSec(1),
    E: plE(),
    AE: plAE(),
  };
}

function plVzipItems(): any[] {
  return [
    plRealGame(),
    // TG prop subgame (probe: "Duel between Players (Goals)", E: []) — must be filtered.
    { I: 780594649, TG: 'Duel between Players (Goals)', O1: 'Saka', O1E: 'Saka', O2: 'Fernandes', O2E: 'Fernandes', L: 'England. Premier League', LE: 'England. Premier League', CN: 'England', S: kickoffSec(1), E: [] },
    // Home vs Away placeholder (probe) — must be filtered.
    { I: 780594650, O1: 'Home', O1E: 'Home', O2: 'Away', O2E: 'Away', L: 'England. Premier League', LE: 'England. Premier League', CN: 'England', S: kickoffSec(1), E: [{ T: 1, C: 2.0, G: 1 }] },
  ];
}

// Same game as a GetGameZip (GE) payload: identical E/AE-derived
// values, plus GE-only markets (correct scores, a combo).
function plGameZipValue(): any {
  return {
    GE: [
      { G: 1, E: [[{ T: 1, C: 2.1 }, { T: 2, C: 3.4 }, { T: 3, C: 3.8 }]] },
      { G: 8, E: [[{ T: 4, C: 1.35 }, { T: 5, C: 1.25 }, { T: 6, C: 1.9 }]] },
      { G: 2, E: [[{ T: 7, P: -1.5, C: 2.6 }, { T: 7, P: 0, C: 1.65 }, { T: 8, P: -1.5, C: 2.7 }, { T: 8, P: 0, C: 2.1 }]] },
      { G: 17, E: [[{ T: 9, P: 1.5, C: 1.3 }, { T: 9, P: 2.5, C: 1.9 }, { T: 9, P: 3.5, C: 3.1 }, { T: 9, P: 4.5, C: 3.2 }, { T: 10, P: 1.5, C: 3.3 }, { T: 10, P: 2.5, C: 1.95 }, { T: 10, P: 3.5, C: 1.4 }, { T: 10, P: 4.5, C: 1.35 }]] },
      { G: 19, E: [[{ T: 180, C: 1.95 }, { T: 181, C: 1.85 }]] },
      { G: 136, E: [[{ T: 731, P: 1.0, C: 8.5 }, { T: 731, P: 2.001, C: 12 }]] },
      { G: 2663, E: [[{ T: 197, P: 2.5, C: 2.2 }]] },
    ],
    E: plE(),
  };
}

const PL_LEAGUE: any = {
  champId: 88637,
  code: 'england_premier_league',
  name: 'Premier League',
  rawTitle: 'England. Premier League',
  country: 'England',
  aliases: ['england_premier_league', 'premier_league'],
  expectedGames: 24,
};

const B_LEAGUE: any = {
  champId: 77777,
  code: 'spain_la_liga',
  name: 'La Liga',
  rawTitle: 'Spain. La Liga',
  country: 'Spain',
  aliases: ['spain_la_liga', 'la_liga'],
  expectedGames: 22,
};

function bRealGame(): any {
  return {
    I: 780594700,
    O1: 'Barcelona', O1E: 'Barcelona', O2: 'Real Madrid', O2E: 'Real Madrid',
    L: 'Spain. La Liga', LE: 'Spain. La Liga', CN: 'Spain',
    S: kickoffSec(1),
    E: [
      { T: 1, C: 1.9, G: 1 }, { T: 2, C: 3.8, G: 1 }, { T: 3, C: 4.2, G: 1 },
      { T: 9, P: 2.5, C: 1.85, G: 17 }, { T: 10, P: 2.5, C: 2.0, G: 17 },
    ],
    AE: [{ G: 17, ME: [{ T: 9, P: 4.5, C: 3.4 }, { T: 10, P: 4.5, C: 1.3 }] }],
  };
}

// 50-item champ payload for the truncation test (GC 60 > 50, exactly
// 50 items returned): 50 games for other teams, none for the fixture.
function truncatedItems(): any[] {
  const items: any[] = [];
  for (let i = 0; i < 50; i++) {
    items.push({
      I: 790000000 + i,
      O1: `Trunc Home ${i}`, O1E: `Trunc Home ${i}`,
      O2: `Trunc Away ${i}`, O2E: `Trunc Away ${i}`,
      L: 'Trunc League', LE: 'Trunc League', CN: 'Trunc',
      S: kickoffSec(1),
      E: [{ T: 1, C: 2.0, G: 1 }],
      AE: [],
    });
  }
  return items;
}

const TRUNC_LEAGUE: any = {
  champId: 99999,
  code: 'trunc_league',
  name: 'Trunc League',
  rawTitle: 'Trunc League',
  country: 'Trunc',
  aliases: ['trunc_league'],
  expectedGames: 60,
};

function stubVzipFetch(vzipCalls: string[]) {
  return async (pathAndQuery: string, _signal?: AbortSignal) => {
    if (pathAndQuery.includes('Get1x2_VZip') && pathAndQuery.includes('champs=')) {
      vzipCalls.push(pathAndQuery);
      if (pathAndQuery.includes('champs=88637')) {
        return { data: { Value: plVzipItems() }, ok: true, status: 200, rateLimited: false, transient: false };
      }
      if (pathAndQuery.includes('champs=77777')) {
        return { data: { Value: [bRealGame()] }, ok: true, status: 200, rateLimited: false, transient: false };
      }
      if (pathAndQuery.includes('champs=99999')) {
        return { data: { Value: truncatedItems() }, ok: true, status: 200, rateLimited: false, transient: false };
      }
      return { data: { Value: [] }, ok: true, status: 200, rateLimited: false, transient: false };
    }
    return { data: null, ok: false, status: 404, rateLimited: false, transient: false };
  };
}

test('U1-AE: slimming keeps AE (top listing game carries alternate lines)', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const origFetch = svc.fetchMelbetJsonDetailed;
  svc.fetchMelbetJsonDetailed = async (pathAndQuery: string) => {
    if (pathAndQuery.includes('Get1x2_VZip')) {
      return { data: { Value: [plRealGame()] }, ok: true, status: 200, rateLimited: false, transient: false };
    }
    return { data: null, ok: false, status: 404, rateLimited: false, transient: false };
  };
  try {
    const games = await svc.getTopListingGames();
    assert.equal(games.length, 1, 'top listing should return the stubbed game');
    // OLD code: slimGameSummary drops AE entirely — this fails.
    assert.ok(Array.isArray(games[0].AE), 'slimmed game must keep its AE array');
    assert.equal(games[0].AE.length, 2);
    assert.equal(games[0].AE[0].G, 2);
    assert.equal(games[0].AE[0].ME[0].C, 1.65);
    assert.equal(games[0].AE[1].ME[0].C, 3.2);
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.trimIdleCaches();
  }
});

test('U1-AE: parseGameZipToOdds merges AE alternate lines (DNB at 0, OVER_45); E wins conflicts', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  const parsed = svc.parseGameZipToOdds({ E: plE(), AE: plAE() }, 780594648);
  assert.ok(parsed, 'E+AE payload must parse');
  const keys = parsed.marketOddsByKey;
  // AE-only markets (not in E): OLD code drops AE, so these fail.
  assert.equal(keys.OVER_45, 3.2, 'OVER_45 lives only in AE');
  assert.equal(keys.UNDER_45, 1.35, 'UNDER_45 lives only in AE');
  assert.equal(keys.DNB_HOME, 1.65, 'DNB_HOME (P=0) lives only in AE');
  assert.equal(keys.DNB_AWAY, 2.1, 'DNB_AWAY (P=0) lives only in AE');
  // E markets unchanged, and E wins the OVER_25 conflict (1.9, not AE's 1.8).
  assert.equal(keys.HOME_WIN, 2.1);
  assert.equal(keys.DRAW, 3.4);
  assert.equal(keys.AWAY_WIN, 3.8);
  assert.equal(keys.OVER_25, 1.9, 'E value must win over a conflicting AE line');
  assert.equal(keys.OVER_15, 1.3);
  assert.equal(keys.BTTS_YES, 1.95);
  assert.equal(parsed.over45Odds, 3.2);
  assert.equal(parsed.dnbHomeOdds, 1.65);
});

test('U1-parity: E+AE market values are identical to the same game via GetGameZip (GE)', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  const fromListing = svc.parseGameZipToOdds({ E: plE(), AE: plAE() }, 780594648);
  const fromGameZip = svc.parseGameZipToOdds(plGameZipValue(), 780594648);
  assert.ok(fromListing && fromGameZip, 'both payloads must parse');
  // Every market the E+AE harvest produces must carry the IDENTICAL
  // stored value the GetGameZip path would store for that fixture+market.
  // OLD code: AE is ignored, so OVER_45/DNB are missing from the
  // listing parse and this fails.
  for (const [key, val] of Object.entries(fromListing.marketOddsByKey)) {
    assert.equal(
      (fromGameZip.marketOddsByKey as any)[key],
      val,
      `market ${key}: harvest value ${val} must equal GetGameZip value ${(fromGameZip.marketOddsByKey as any)[key]}`
    );
  }
  // And the GE-only set is exactly the documented remainder (correct
  // scores, combos) — the harvest does not claim to carry those.
  assert.ok(fromGameZip.correctScores && fromGameZip.correctScores['1-0'] === 8.5, 'GE carries correct scores');
  assert.equal(fromGameZip.marketOddsByKey.COMBO_1_OVER_25, 2.2, 'GE carries combos');
  assert.equal(fromListing.marketOddsByKey.COMBO_1_OVER_25, undefined, 'E+AE does not carry combos (GE-only)');
  assert.equal(fromListing.correctScores, undefined, 'E+AE does not carry correct scores (GE-only)');
});

test('U1-harvest: one VZip request per champ persists E+AE odds; TG subgames and placeholders filtered', async () => {
  const { db, melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  const origTop = svc.getTopListingGames;
  const origFetchOdds = svc.fetchMatchOdds;
  const fetchOddsCalls: string[] = [];
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [PL_LEAGUE];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchOddsCalls.push(matchId);
    return null;
  };
  try {
    const counters = createSyncCounters();
    const fixture = u1Fixture('u1_h1_ars', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1);
    const result = await svc.harvestVzipOddsForFixtures([fixture], { counters });
    // OLD code: harvestVzipOddsForFixtures does not exist — this fails.
    assert.equal(vzipCalls.length, 1, `exactly one VZip request for the one champ, got ${vzipCalls.length}`);
    assert.ok(vzipCalls[0].includes('champs=88637'), `VZip request must be champs-scoped, got ${vzipCalls[0]}`);
    assert.ok(vzipCalls[0].includes('count=500'), 'VZip request must use count=500');
    assert.equal(result.fixturesMatched, 1, 'the real PL game must match its fixture');
    assert.equal(result.champsFetched, 1);
    assert.equal(result.champsTruncated, 0);
    assert.deepEqual(fetchOddsCalls, [], 'the harvest itself must never call the per-fixture GetGameZip path');
    // Stored odds: E+AE values, identical to a direct parse.
    const stored = db.getMatchOddsCache('u1_h1_ars');
    assert.ok(stored, 'harvested odds must be persisted');
    assert.equal(stored.homeOdds, 2.1);
    assert.equal(stored.marketOddsByKey.OVER_45, 3.2, 'AE-only OVER_45 must be stored');
    assert.equal(stored.marketOddsByKey.DNB_HOME, 1.65, 'AE-only DNB_HOME must be stored');
    assert.equal(stored.marketOddsByKey.OVER_25, 1.9, 'E value must win the AE conflict in stored odds');
    // Counter row: the VZip per-champ row is populated, with only the
    // REAL game counted (TG subgame + placeholder filtered out).
    assert.equal(counters.vzip.champs.length, 1);
    const row = counters.vzip.champs[0];
    assert.equal(row.champId, 88637);
    assert.equal(row.vzipItems, 1, 'vzipItems must count real games only (TG + placeholder filtered)');
    assert.equal(row.realGames, 1);
    assert.equal(row.truncated, false);
    assert.equal(row.failed, false);
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetchOdds;
    svc.trimIdleCaches();
  }
});

test('U1-harvest: a fixture missing from the harvest still goes through GetGameZip', async () => {
  const { melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  const origTop = svc.getTopListingGames;
  const origFetchOdds = svc.fetchMatchOdds;
  const fetchOddsCalls: string[] = [];
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [PL_LEAGUE];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchOddsCalls.push(matchId);
    return null;
  };
  try {
    const counters = createSyncCounters();
    const hit = u1Fixture('u1_h2_hit', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1);
    // Same champ, different teams — not in the VZip response.
    const miss = u1Fixture('u1_h2_miss', 'Chelsea', 'Liverpool', 'england_premier_league', 'England: Premier League', 1);
    // League with no Melbet champ at all.
    const unknown = u1Fixture('u1_h2_unk', 'Alpha FC', 'Beta United', 'nowhere_league', 'Nowhere League', 1);
    const result = await svc.harvestVzipOddsForFixtures([hit, miss, unknown], { counters });
    assert.equal(result.fixturesMatched, 1, 'only the listed game is harvested');
    assert.equal(result.fixturesMissed, 1, 'the unlisted same-champ fixture is a miss, not a match');
    assert.equal(vzipCalls.length, 1, 'one VZip request for the one champ with candidates');
    // The harvest does not call GetGameZip itself; the prefetch after
    // it must send exactly the two missed fixtures down that path.
    assert.deepEqual(fetchOddsCalls, [], 'harvest must not call fetchMatchOdds');
    const fetched = await svc.prefetchOddsForUpcomingFixtures(
      [hit, miss, unknown],
      0,
      6,
      undefined,
      { skipPredictionSync: true }
    );
    assert.equal(fetched, 0, 'stubbed fetches return null, so nothing new is captured');
    assert.deepEqual(
      [...fetchOddsCalls].sort(),
      ['u1_h2_miss', 'u1_h2_unk'].sort(),
      `only the harvest-missed fixtures may go through GetGameZip, got ${JSON.stringify(fetchOddsCalls)}`
    );
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetchOdds;
    svc.trimIdleCaches();
  }
});

test('U1-date-guard: a same-pair fixture days away from the harvested game never inherits its odds', async () => {
  const { db, melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  const origTop = svc.getTopListingGames;
  const origFetchOdds = svc.fetchMatchOdds;
  const fetchOddsCalls: string[] = [];
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [PL_LEAGUE];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchOddsCalls.push(matchId);
    return null;
  };
  try {
    const counters = createSyncCounters();
    // Same pair, same champ — one kicking off with the harvested game
    // (tomorrow 18:00), one 3 days later.
    const today = u1Fixture('u1_h3_now', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1);
    const later = u1Fixture('u1_h3_later', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 4);
    const result = await svc.harvestVzipOddsForFixtures([today, later], { counters });
    assert.equal(result.fixturesMatched, 1, 'only the fixture on the harvested game day matches');
    assert.ok(db.getMatchOddsCache('u1_h3_now'), 'the on-day fixture must have harvested odds');
    assert.equal(db.getMatchOddsCache('u1_h3_later'), null, 'the fixture 3 days later must NOT inherit the harvested odds');
    // And the later fixture must go down the per-fixture path instead.
    await svc.prefetchOddsForUpcomingFixtures([today, later], 0, 6, undefined, { skipPredictionSync: true });
    assert.deepEqual(fetchOddsCalls, ['u1_h3_later'], `only the later fixture may go through GetGameZip, got ${JSON.stringify(fetchOddsCalls)}`);
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetchOdds;
    svc.trimIdleCaches();
  }
});

test('U1-date-guard: top-listing fast-ingest does not give today\'s odds to a same-pair fixture days away', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const origTop = svc.getTopListingGames;
  const origFetchOdds = svc.fetchMatchOdds;
  const fetchOddsCalls: string[] = [];
  // Top listing holds today's Arsenal–Man Utd game.
  svc.getTopListingGames = async () => [plRealGame()];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchOddsCalls.push(matchId);
    return null;
  };
  try {
    const later = u1Fixture('u1_h3b_later', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 4);
    await svc.prefetchOddsForUpcomingFixtures([later], 0, 6, undefined, { skipPredictionSync: true });
    // OLD code: fast-ingest matches by team name with no date check,
    // so the fixture is fast-ingested and fetchMatchOdds is never called.
    assert.deepEqual(fetchOddsCalls, ['u1_h3b_later'], 'a fixture 3 days out must not fast-ingest today\'s odds');
  } finally {
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetchOdds;
    svc.trimIdleCaches();
  }
});

test('U1-truncation: a champ hitting the 50-item cap is flagged and its missing fixtures fall back', async () => {
  const { melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  const origTop = svc.getTopListingGames;
  const origFetchOdds = svc.fetchMatchOdds;
  const fetchOddsCalls: string[] = [];
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [TRUNC_LEAGUE];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchOddsCalls.push(matchId);
    return null;
  };
  try {
    const counters = createSyncCounters();
    // GC 60, VZip returns exactly 50 items, none for this fixture.
    const fixture = u1Fixture('u1_h4_miss', 'Trunc Hero', 'Trunc Villain', 'trunc_league', 'Trunc League', 1);
    const result = await svc.harvestVzipOddsForFixtures([fixture], { counters });
    assert.equal(result.fixturesMatched, 0, 'nothing in the truncated response matches');
    assert.equal(result.champsTruncated, 1, 'the 50-item cap must be flagged');
    assert.equal(counters.vzip.champs.length, 1);
    assert.equal(counters.vzip.champs[0].truncated, true, 'the counter row must carry truncated=true');
    assert.equal(counters.vzip.champs[0].champId, 99999);
    // The missing fixture is NOT silently dropped: it goes through GetGameZip.
    await svc.prefetchOddsForUpcomingFixtures([fixture], 0, 6, undefined, { skipPredictionSync: true });
    assert.deepEqual(fetchOddsCalls, ['u1_h4_miss'], 'a truncated champ\'s missing fixture must fall back to GetGameZip');
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetchOdds;
    svc.trimIdleCaches();
  }
});

test('U1-TTL: harvest skips a champ whose fixtures all have fresh cached odds; a stale champ is harvested', async () => {
  const { sqliteClient, db, melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  const origTop = svc.getTopListingGames;
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [PL_LEAGUE, B_LEAGUE];
  svc.getTopListingGames = async () => [];
  try {
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 10 * HOUR_MS).toISOString();
    // PL fixture: fresh cached odds (kickoff tomorrow 18:00 -> 2h TTL;
    // saved just now -> fresh).
    db.saveMatchOddsBatch([{
      fixtureId: 'u1_h5_fresh',
      odds: { provider: 'MELBET', homeOdds: 1.8, drawOdds: 3.6, awayOdds: 4.5, over25Odds: 1.9, marketOddsByKey: { HOME_WIN: 1.8 }, oddsUpdatedAt: nowIso, fetchedAt: nowIso } as any,
    }]);
    // La Liga fixture: stale cached odds (10h old, 2h TTL) -> must be harvested.
    const staleJson = JSON.stringify({
      provider: 'MELBET', homeOdds: 1.9, drawOdds: 3.8, awayOdds: 4.2, over25Odds: 1.85,
      marketOddsByKey: { HOME_WIN: 1.9 }, oddsUpdatedAt: staleIso, fetchedAt: staleIso,
    });
    sqliteClient.sqliteDb
      .prepare('INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at) VALUES (?, ?, ?)')
      .run('u1_h5_stale', staleJson, staleIso);

    const counters = createSyncCounters();
    const fresh = u1Fixture('u1_h5_fresh', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1);
    const stale = u1Fixture('u1_h5_stale', 'Barcelona', 'Real Madrid', 'spain_la_liga', 'Spain: La Liga', 1);
    const result = await svc.harvestVzipOddsForFixtures([fresh, stale], { counters });
    // OLD code: no harvest — this fails. NEW code: only La Liga is fetched.
    assert.equal(vzipCalls.length, 1, `only the stale fixture's champ may be fetched, got ${vzipCalls.length}: ${JSON.stringify(vzipCalls)}`);
    assert.ok(vzipCalls[0].includes('champs=77777'), `the fetched champ must be La Liga, got ${vzipCalls[0]}`);
    assert.equal(result.fixturesMatched, 1);
    // The fresh fixture's stored odds are untouched (not re-fetched).
    const freshStored = db.getMatchOddsCache('u1_h5_fresh');
    assert.ok(freshStored);
    assert.equal(freshStored.homeOdds, 1.8, 'fresh cached odds must not be overwritten by the harvest');
    // The stale fixture now carries the harvested La Liga values.
    const staleStored = db.getMatchOddsCache('u1_h5_stale');
    assert.ok(staleStored);
    assert.equal(staleStored.homeOdds, 1.9, 'stale fixture must carry the harvested home odds');
    assert.equal(staleStored.marketOddsByKey.OVER_45, 3.4, 'stale fixture must carry harvested AE odds');
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.getTopListingGames = origTop;
    svc.trimIdleCaches();
  }
});

test('U1-GE-preserve: harvested odds keep previously cached GE-only markets (correct scores, combos)', async () => {
  const { sqliteClient, db, melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  const origTop = svc.getTopListingGames;
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [PL_LEAGUE];
  svc.getTopListingGames = async () => [];
  try {
    // Fixture with STALE cached odds from an earlier GetGameZip: full
    // GE set (correct scores + a combo) plus E values that the harvest
    // is about to refresh. 10h old vs a 2h TTL (kickoff tomorrow).
    const staleIso = new Date(Date.now() - 10 * HOUR_MS).toISOString();
    const staleJson = JSON.stringify({
      provider: 'MELBET',
      homeOdds: 2.2, drawOdds: 3.5, awayOdds: 3.6, over25Odds: 2.0,
      marketOddsByKey: { HOME_WIN: 2.2, DRAW: 3.5, AWAY_WIN: 3.6, OVER_25: 2.0, COMBO_1_OVER_25: 2.2 },
      correctScores: { '1-0': 8.5 },
      topCorrectScores: [{ score: '1-0', odds: 8.5, impliedProb: 0.1 }],
      oddsUpdatedAt: staleIso, fetchedAt: staleIso,
    });
    sqliteClient.sqliteDb
      .prepare('INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at) VALUES (?, ?, ?)')
      .run('u1_h6_keep', staleJson, staleIso);

    const counters = createSyncCounters();
    const fixture = u1Fixture('u1_h6_keep', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1);
    const result = await svc.harvestVzipOddsForFixtures([fixture], { counters });
    assert.equal(result.fixturesMatched, 1);
    const stored = db.getMatchOddsCache('u1_h6_keep');
    assert.ok(stored, 'harvested odds must be persisted');
    // Shared markets: fresh harvested values (identical to a direct parse).
    assert.equal(stored.homeOdds, 2.1, 'shared markets take the fresh harvested value');
    assert.equal(stored.marketOddsByKey.OVER_25, 1.9);
    assert.equal(stored.marketOddsByKey.OVER_45, 3.2);
    // GE-only markets the harvest cannot carry must NOT be dropped.
    assert.equal(stored.marketOddsByKey.COMBO_1_OVER_25, 2.2, 'cached combo must survive the harvest save');
    assert.ok(stored.correctScores, 'cached correct scores must survive the harvest save');
    assert.equal(stored.correctScores['1-0'], 8.5);
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.getTopListingGames = origTop;
    svc.trimIdleCaches();
  }
});

test('U1-harvest: fast-ingest from the top listing carries AE odds too', async () => {
  const { db, melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const origTop = svc.getTopListingGames;
  const origFetchOdds = svc.fetchMatchOdds;
  svc.getTopListingGames = async () => [plRealGame()];
  svc.fetchMatchOdds = async () => null;
  try {
    const fixture = u1Fixture('u1_h7_top', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1);
    const fetched = await svc.prefetchOddsForUpcomingFixtures([fixture], 0, 6, undefined, { skipPredictionSync: true });
    assert.equal(fetched, 1, 'the top-listing game must fast-ingest');
    const stored = db.getMatchOddsCache('u1_h7_top');
    assert.ok(stored, 'fast-ingested odds must be persisted');
    // OLD code: fast-ingest is E-only, so OVER_45/DNB are missing.
    assert.equal(stored.marketOddsByKey.OVER_45, 3.2, 'fast-ingested odds must carry AE OVER_45');
    assert.equal(stored.marketOddsByKey.DNB_HOME, 1.65, 'fast-ingested odds must carry AE DNB_HOME');
    assert.equal(stored.homeOdds, 2.1);
  } finally {
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetchOdds;
    svc.trimIdleCaches();
  }
});

test('U1-harvest: shouldStop aborts the harvest with zero requests', async () => {
  const { melbetOddsService, createSyncCounters } = await loadApp();
  const svc: any = melbetOddsService;
  svc.trimIdleCaches();
  const vzipCalls: string[] = [];
  const origFetch = svc.fetchMelbetJsonDetailed;
  const origLeagues = svc.getActiveMelbetLeagues;
  svc.fetchMelbetJsonDetailed = stubVzipFetch(vzipCalls);
  svc.getActiveMelbetLeagues = async () => [PL_LEAGUE, B_LEAGUE];
  try {
    const counters = createSyncCounters();
    const fixtures = [
      u1Fixture('u1_h8_a', 'Arsenal', 'Man Utd', 'england_premier_league', 'England: Premier League', 1),
      u1Fixture('u1_h8_b', 'Barcelona', 'Real Madrid', 'spain_la_liga', 'Spain: La Liga', 1),
    ];
    const result = await svc.harvestVzipOddsForFixtures(fixtures, { counters, shouldStop: () => true });
    assert.equal(vzipCalls.length, 0, 'an aborted harvest must make no requests');
    assert.equal(result.fixturesMatched, 0);
    assert.equal(result.champsFetched, 0);
  } finally {
    svc.fetchMelbetJsonDetailed = origFetch;
    svc.getActiveMelbetLeagues = origLeagues;
    svc.trimIdleCaches();
  }
});
