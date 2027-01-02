import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — GROUP 2 NEGATIVE-RESULT PERSISTENCE (Q3 + M1), 2027-01-02.
//
// Q3: gameMatchCache is capped at 800 entries (150 in low-memory mode)
// while lane 1 resolves ~1,000+ fixtures, so nearly every lane-1
// negative is evicted before the second odds pass runs and the
// honorNegativeGameCacheSinceMs fast-fail can never fire
// (melbetOddsService.ts, resolveMelbetGame).
//
// M1: a never-met H2H pair is re-fetched in the Stage 3 H2H prefetch AND
// again in Stage 4's serial inline loop, every sync, forever —
// persistH2H returns early unless the measurement is populated
// (flashscoreScraperService.ts, "never persist empty cache"), so an
// empty feed leaves nothing behind. Markers must be written ONLY on a
// successful empty feed (never on a failure/timeout), must cut BOTH the
// prefetch and the Stage 4 inline re-fetches, must never block the
// local historical supplement (Group 1: a fixture whose H2H fetch lands
// before ESPN writes its league's history gets the supplement later in
// Stage 4), and must clear when the teams later play each other.
//
// These tests FAIL before the fix and PASS after it. Same stubbed-job
// harness as oddsCap347.test.ts (real temp DB via initSqliteSchema, no
// live network): Melbet top-listing/searches and the Flashscore H2H
// feed fetch are stubbed on the service instances.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). LOW_MEMORY_MODE=1 reproduces Railway Free — the
// mode where the old 150-entry cap bit hardest.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-neg-q3m1-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  // First access through the proxy initialises the real schema.
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { predictionsDb }: any = await import('../core/predictionsDb.js');
  const { ServerEngine }: any = await import('../core/serverEngine.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  loaded = { sqliteClient, db, predictionsDb, ServerEngine, flashscoreScraperService, melbetOddsService };
  return loaded;
}

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const DAY_MS = 24 * 3600 * 1000;

// A successful Flashscore H2H feed with NO H2H sections (no KB÷/KC÷
// markers): the server answered, the pair simply never met. Distinct
// from a failure, where fetchFlashscoreFeed returns null.
const EMPTY_H2H_FEED = 'A1÷¬~';

function h2hFixture(id: string, home: string, away: string): any {
  return {
    id,
    flashscoreId: id,
    homeTeam: home,
    awayTeam: away,
    matchDate: dateStr(2),
    kickOffTime: '18:00',
    timestamp: Math.floor(Date.parse(`${dateStr(2)}T18:00:00.000Z`) / 1000),
    league: 'E0',
    leagueName: 'Premier League',
    stage: 'Premier League',
    status: 'SCHEDULED',
  };
}

// Same thin history the 70%-gate / odds-cap tests use: enough for the
// engine to run, thin enough that every fixture is a thin-data
// prediction.
const thinHistory: any[] = [
  { id: 'thin_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 4, ftag: 0, ftr: 'H' },
  { id: 'thin_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 0, ftag: 4, ftr: 'A' },
  { id: 'thin_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-15', homeTeam: 'Alpha FC', awayTeam: 'Delta City', fthg: 5, ftag: 1, ftr: 'H' },
  { id: 'thin_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-02', homeTeam: 'Beta United', awayTeam: 'Gamma Town', fthg: 0, ftag: 3, ftr: 'A' },
  { id: 'thin_5', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-09', homeTeam: 'Delta City', awayTeam: 'Beta United', fthg: 4, ftag: 1, ftr: 'A' },
  { id: 'thin_6', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-16', homeTeam: 'Beta United', awayTeam: 'Epsilon FC', fthg: 1, ftag: 4, ftr: 'A' },
];

test('Q3: lane-1 negatives survive to pass 2 — 600 resolutions retained in low-memory mode', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  const origTop = svc.getTopListingGames;
  const origSearch = svc.searchMelbetGames;
  let topCalls = 0;
  let searchCalls = 0;
  // No Melbet listing, no search hits: every resolve is a negative.
  svc.getTopListingGames = async () => { topCalls++; return []; };
  svc.searchMelbetGames = async () => { searchCalls++; return []; };
  try {
    const N = 600;
    for (let i = 0; i < N; i++) {
      const res = await svc.resolveMelbetGame({
        matchId: `q3_neg_${i}`,
        homeTeam: `Q3 Home ${i}`,
        awayTeam: `Q3 Away ${i}`,
        matchDate: dateStr(1),
        kickOffTime: '18:00',
        timestamp: Math.floor(Date.parse(`${dateStr(1)}T18:00:00.000Z`) / 1000),
        status: 'SCHEDULED',
      });
      assert.equal(res, null);
    }
    // OLD code (low-memory cap 150): only the last 150 negatives
    // survive — the first ~450 are evicted before pass 2 runs.
    assert.equal(svc.gameMatchCache.size, N, `expected all ${N} resolutions retained, got ${svc.gameMatchCache.size}`);
  } finally {
    svc.getTopListingGames = origTop;
    svc.searchMelbetGames = origSearch;
  }
});

test('Q3: second-pass horizon fast-fail fires for retained negatives, and positives are still re-proved', async () => {
  const { melbetOddsService } = await loadApp();
  const svc: any = melbetOddsService;
  const origTop = svc.getTopListingGames;
  const origSearch = svc.searchMelbetGames;
  let topCalls = 0;
  let searchCalls = 0;
  svc.getTopListingGames = async () => { topCalls++; return []; };
  svc.searchMelbetGames = async () => { searchCalls++; return []; };
  try {
    const jobStart = Date.now();
    const N = 200;
    const lookup = (i: number) => ({
      matchId: `q3_hor_${i}`,
      homeTeam: `Q3H Home ${i}`,
      awayTeam: `Q3H Away ${i}`,
      matchDate: dateStr(1),
      kickOffTime: '18:00',
      timestamp: Math.floor(Date.parse(`${dateStr(1)}T18:00:00.000Z`) / 1000),
      status: 'SCHEDULED',
    });
    for (let i = 0; i < N; i++) {
      assert.equal(await svc.resolveMelbetGame(lookup(i)), null);
    }
    // A positive entry (seeded directly — it stands for a lane-1 hit)
    // must NOT be honoured by the negative horizon: pass 2 re-proves
    // positives (game ids can rotate; odds must refresh).
    const posKey = `q3_hor_pos|q3h pos home|q3h pos away|${dateStr(1)}`;
    svc.gameMatchCache.set(posKey, { resolvedAt: Date.now(), gameId: 123456, isLive: false });

    const topBefore = topCalls;
    const searchBefore = searchCalls;
    for (let i = 0; i < N; i++) {
      const res = await svc.resolveMelbetGame(lookup(i), true, undefined, jobStart);
      assert.equal(res, null);
    }
    // OLD code: the first ~50 negatives were evicted by the 150 cap
    // (200 resolves + the seeded positive), so pass 2 re-pays the
    // top-listing + searches for them.
    assert.equal(topCalls, topBefore, 'pass-2 negatives must fail fast with zero top-listing calls');
    assert.equal(searchCalls, searchBefore, 'pass-2 negatives must fail fast with zero search calls');

    // The seeded positive is re-resolved, not fast-failed.
    const posRes = await svc.resolveMelbetGame(
      { matchId: 'q3_hor_pos', homeTeam: 'Q3H Pos Home', awayTeam: 'Q3H Pos Away', matchDate: dateStr(1), kickOffTime: '18:00', timestamp: Math.floor(Date.parse(`${dateStr(1)}T18:00:00.000Z`) / 1000), status: 'SCHEDULED' },
      true, undefined, jobStart
    );
    assert.equal(posRes, null, 'empty stubs re-prove the positive as absent');
    assert.ok(searchCalls > searchBefore, 'the positive must be re-proved over the network, not honoured');
  } finally {
    svc.getTopListingGames = origTop;
    svc.searchMelbetGames = origSearch;
  }
});

test('M1: never-met pair fetched once by prefetch, skipped on the next sync (markers persisted)', async () => {
  const { flashscoreScraperService, sqliteClient } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    const fixtures = [
      h2hFixture('fs_H2Hm1A01', 'Aldergrove City', 'Bramble Town'),
      h2hFixture('fs_H2Hm1B02', 'Copperfield Rovers', 'Dunmore Athletic'),
    ];
    const c1 = await flashscoreScraperService.prefetchH2HForUpcomingFixtures(fixtures, 0, 6, () => false);
    assert.equal(fetchCount, 2, 'first prefetch fetches each never-met pair once');
    assert.equal(c1, 0, 'never-met pairs populate nothing');
    const rows = sqliteClient.sqliteDb.prepare('SELECT pair_key, marked_at FROM h2h_never_met_markers').all() as any[];
    assert.equal(rows.length, 2, 'one marker per never-met pair must be persisted');

    const c2 = await flashscoreScraperService.prefetchH2HForUpcomingFixtures(fixtures, 0, 6, () => false);
    // OLD code: no marker exists, so the prefetch fetches both pairs
    // again (fetchCount 4).
    assert.equal(fetchCount, 2, 'second prefetch must not re-fetch marked never-met pairs');
    assert.equal(c2, 0);
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: Stage 4 inline call does not re-fetch a marked never-met pair', async () => {
  const { flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    // First call (Stage 3 prefetch shape) proves the pair never met.
    const first = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1C03', 'Elmsworth United', 'Foxhollow FC', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 1);
    assert.equal(first.matchesCount, 0);
    // Second call (Stage 4 serial inline shape) must not fetch again.
    const second = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1C03', 'Elmsworth United', 'Foxhollow FC', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    // OLD code: the inline call re-fetches (fetchCount 2).
    assert.equal(fetchCount, 1, 'Stage 4 inline call must not re-fetch a marked never-met pair');
    assert.equal(second.matchesCount, 0);
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: marker clears when the teams later play each other', async () => {
  const { flashscoreScraperService, sqliteClient, db } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1D04', 'Glenmara City', 'Harborview Town', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 1);
    const marked = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers').get() as any;
    assert.ok(marked.n >= 1, 'marker must exist before the teams play');

    // The pair plays: a finished match lands in the daily feed and is
    // ingested into historical_matches (the production invalidation
    // trigger — fetchAndParseFeed saves finished matches there).
    db.insertHistoricalMatches([{
      id: 'hist_m1d_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026',
      matchDate: dateStr(-1), homeTeam: 'Glenmara City', awayTeam: 'Harborview Town',
      fthg: 2, ftag: 1, ftr: 'H',
    }]);

    const after = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1D04', 'Glenmara City', 'Harborview Town', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 2, 'after the teams play, the pair must be re-fetched (marker cleared)');
    assert.equal(after.matchesCount, 1, 'the played meeting must now be visible in H2H');
    const key = db.buildNeverMetH2HPairKey('Glenmara City', 'Harborview Town');
    const stillMarked = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers WHERE pair_key = ?').get(key) as any;
    assert.equal(stillMarked.n, 0, 'marker must not survive the pair playing');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: a fetch failure never writes a marker (the pair is re-fetched next time)', async () => {
  const { flashscoreScraperService, sqliteClient, db } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  // Failure: null, exactly what fetchFlashscoreFeed returns when every
  // mirror fails / times out.
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return null; }
    return null;
  };
  try {
    const key = db.buildNeverMetH2HPairKey('Ironbridge Rovers', 'Juniper Vale');
    const before = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers WHERE pair_key = ?').get(key) as any;
    assert.equal(before.n, 0);
    await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1E05', 'Ironbridge Rovers', 'Juniper Vale', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 1);
    const afterFail = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers WHERE pair_key = ?').get(key) as any;
    assert.equal(afterFail.n, 0, 'a failed fetch must never mark the pair never-met');
    await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1E05', 'Ironbridge Rovers', 'Juniper Vale', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 2, 'a failed pair must be re-proved on the next call');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: a pair that HAS met is never marker-skipped', async () => {
  const { flashscoreScraperService, sqliteClient, db } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    db.insertHistoricalMatches([{
      id: 'hist_m1e_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026',
      matchDate: dateStr(-30), homeTeam: 'Kingsford City', awayTeam: 'Lakeside United',
      fthg: 1, ftag: 1, ftr: 'D',
    }]);
    const res = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1F06', 'Kingsford City', 'Lakeside United', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(res.matchesCount, 1, 'the known meeting must be returned from the supplement');
    const key = db.buildNeverMetH2HPairKey('Kingsford City', 'Lakeside United');
    const marked = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers WHERE pair_key = ?').get(key) as any;
    assert.equal(marked.n, 0, 'a pair with a known meeting must never be marked never-met');
    // The populated measurement is now cached, but it is THIN (1 recent
    // match each side), so the pre-existing "enrich thin cache" path
    // still re-fetches it on the next call (existing-cache early return
    // requires 10 recents each) — that path is untouched by M1. What
    // M1 guarantees is only that no never-met marker is ever written
    // for this pair (asserted above), so the pair is never skipped on
    // a "never met" basis.
    const res2 = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1F06', 'Kingsford City', 'Lakeside United', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(res2.matchesCount, 1);
    assert.equal(fetchCount, 2, 'thin cached measurement is re-fetched by the pre-existing enrichment path');
    const markedAfter = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers WHERE pair_key = ?').get(key) as any;
    assert.equal(markedAfter.n, 0, 'still no marker after the re-fetch');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: a marker never blocks the local historical supplement (Group 1 path)', async () => {
  const { flashscoreScraperService, db } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    // Pair G never met: first call proves it and marks it.
    const first = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1G07', 'Maplewood FC', 'Northfield Town', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 1);
    assert.equal(first.matchesCount, 0);
    assert.equal((first.homeRecentMatches || []).length, 0);

    // ESPN-style backfill lands AFTER the mark: history for the home
    // team against OTHER teams (no direct meeting — the marker stays
    // valid), so the supplement becomes populated.
    db.insertHistoricalMatches([
      { id: 'hist_m1g_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-10), homeTeam: 'Maplewood FC', awayTeam: 'Oakhaven Athletic', fthg: 3, ftag: 0, ftr: 'H' },
      { id: 'hist_m1g_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-3), homeTeam: 'Pinecrest Rovers', awayTeam: 'Maplewood FC', fthg: 1, ftag: 2, ftr: 'A' },
    ]);

    // Stage 4 re-checks the same fixture: it must get the supplement
    // (as it would have after a wasted remote fetch) with zero new
    // fetches, and the marker must survive (the teams still never met).
    const second = await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1G07', 'Maplewood FC', 'Northfield Town', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    // OLD code: no marker, so this re-fetches (fetchCount 2) — the
    // supplement is still returned, but only after paying the fetch.
    assert.equal(fetchCount, 1, 'the supplement must be served from the marker path with zero new fetches');
    assert.ok((second.homeRecentMatches || []).length >= 2, 'the supplement (home recents) must be returned despite the marker');
    const key = db.buildNeverMetH2HPairKey('Maplewood FC', 'Northfield Town');
    const { sqliteClient } = await loadApp();
    const stillMarked = sqliteClient.sqliteDb.prepare('SELECT COUNT(*) AS n FROM h2h_never_met_markers WHERE pair_key = ?').get(key) as any;
    assert.equal(stillMarked.n, 1, 'marker stays: the supplement is team recents, not a direct meeting');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: an expired marker is ignored and the pair is re-fetched', async () => {
  const { flashscoreScraperService, sqliteClient, db } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1H08', 'Quarrybank City', 'Ravenswood FC', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 1);
    const key = db.buildNeverMetH2HPairKey('Quarrybank City', 'Ravenswood FC');
    // Age the marker past the 7-day TTL.
    sqliteClient.sqliteDb.prepare('UPDATE h2h_never_met_markers SET marked_at = ? WHERE pair_key = ?').run(Date.now() - 8 * DAY_MS, key);
    await flashscoreScraperService.getMatchHeadToHead('fs_H2Hm1H08', 'Quarrybank City', 'Ravenswood FC', { div: 'E0', leagueName: 'Premier League', stage: 'Premier League' });
    assert.equal(fetchCount, 2, 'an expired marker must not skip the fetch');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('M1: Stage 4 predicts the full set and never-met pairs are fetched once across two runs', async () => {
  const { ServerEngine, predictionsDb, flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) { fetchCount++; return EMPTY_H2H_FEED; }
    return null;
  };
  try {
    const fixtures = [
      h2hFixture('fs_H2Hm1I09', 'Stonebridge United', 'Thornfield Town'),
      h2hFixture('fs_H2Hm1J10', 'Upton Park Rangers', 'Valewood City'),
      h2hFixture('fs_H2Hm1K11', 'Wexford Athletic', 'Yarmouth Rovers'),
      h2hFixture('fs_H2Hm1L12', 'Zetland FC', 'Ashford United'),
      h2hFixture('fs_H2Hm1M13', 'Bramley Town', 'Cranbrook City'),
      h2hFixture('fs_H2Hm1N14', 'Drayton FC', 'Eastham Rovers'),
    ];
    const ids = fixtures.map((f: any) => f.id);
    const countStored = () => {
      const stored = predictionsDb.getPredictionsByIds(ids);
      let n = 0;
      for (const id of ids) if (stored.get(id)?.prediction) n++;
      return n;
    };
    const runOpts: any = {
      skipRemoteH2H: false, // as Stage 4 calls it
      alreadyClearedUpcoming: false,
      collectFixtures: false,
      shouldCancel: () => false,
      precomputedMatches: thinHistory,
      precomputedVolatilityRecords: [],
      precomputedLeagueRules: [],
      precomputedCalibrationProfile: null,
    };
    await ServerEngine.recalculateUpcomingFromDbInChunks(fixtures, 10, undefined, runOpts);
    assert.equal(countStored(), 6, 'first Stage 4 run must predict all 6 fixtures');
    assert.equal(fetchCount, 6, 'first run fetches H2H once per never-met pair');
    await sleep(50);
    await ServerEngine.recalculateUpcomingFromDbInChunks(fixtures, 10, undefined, runOpts);
    assert.equal(countStored(), 6, 'second Stage 4 run must still predict all 6 fixtures (counts unchanged)');
    // OLD code: empty H2H is never persisted, so the second run pays
    // all 6 serial inline fetches again (fetchCount 12).
    assert.equal(fetchCount, 6, 'second run must not re-fetch the marked never-met pairs');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});
