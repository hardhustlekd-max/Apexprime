import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — PHASE 1 PER-LANE COUNTERS, 2027-01-02.
//
// Spec: FULL_SYNC_SPEED_ANALYSIS.md §9 + FULL_SYNC_UNDER_10_MIN.md §7
// ("What still needs measuring"). Observation only — no behaviour
// change: counters size the medium changes (U2 shots markers, U3 H2H
// local-derivation) and verify the U6 incremental model later. They
// must be cheap: counters only, no extra requests, no extra stored
// rows beyond a small per-sync summary (log lines + the existing
// job/lane summary structures).
//
// Covered, per Full Sync (and per lane where it makes sense):
//   1. H2H miss/never-met split (never-met vs failed)
//   2. Shots targets per sync (targets, empty/not_found, per-chunk dups)
//   3. Engine CPU per fixture (Stage 4 total vs fetch/wait vs CPU)
//   4. Per-host request counts per lane + 429 counts
//   5. Odds TTL-fresh skip count (Q4 honorOddsTtl, lane 1 + pass 2)
//   6. Backfill crawl size (leagues crawled, new matches found)
//   7. VZip coverage per champ (shape recorded now; harvest not built)
//   8. H2H pairs whose history already exists in SQLite (>=1 / >=3)
//   9. Daily incremental request counts by lane (structure only)
//
// These tests FAIL before the fix and PASS after it. Same stubbed-job
// harness as the Group 1/2/3 files (real temp DB, no live network).
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). LOW_MEMORY_MODE=1 reproduces Railway Free.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-counters-p1-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { predictionsDb }: any = await import('../core/predictionsDb.js');
  const { ServerEngine }: any = await import('../core/serverEngine.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { HostRateLimiter }: any = await import('./hostRateLimiter.js');
  const countersMod: any = await import('./syncCounters.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  loaded = {
    sqliteClient,
    db,
    predictionsDb,
    ServerEngine,
    flashscoreScraperService,
    melbetOddsService,
    HostRateLimiter,
    countersMod,
  };
  return loaded;
}

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const HOUR_MS = 3600_000;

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

// Same thin history the 70%-gate / odds-cap tests use: enough for the
// engine to run, thin enough that every fixture is a thin-data
// prediction.
const thinHistory: any[] = [
  { id: 'thin_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 4, ftag: 0, ftr: 'H' },
  { id: 'thin_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 0, ftag: 4, ftr: 'A' },
  { id: 'thin_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-15', homeTeam: 'Alpha FC', awayTeam: 'Delta City', fthg: 5, ftag: 1, ftr: 'H' },
  { id: 'thin_4', div: 'E0', leagueName: 'Premier League', season: '2026-06-02', homeTeam: 'Beta United', awayTeam: 'Gamma Town', fthg: 0, ftag: 3, ftr: 'A' },
  { id: 'thin_5', div: 'E0', leagueName: 'Premier League', season: '2026-06-09', homeTeam: 'Delta City', awayTeam: 'Beta United', fthg: 4, ftag: 1, ftr: 'A' },
  { id: 'thin_6', div: 'E0', leagueName: 'Premier League', season: '2026-06-16', homeTeam: 'Beta United', awayTeam: 'Epsilon FC', fthg: 1, ftag: 4, ftr: 'A' },
];

// --- Counters module shape (items 1-9 share this) ---

test('counters: create/snapshot/diff/format are pure, JSON-safe and greppable', async () => {
  const { countersMod } = await loadApp();
  const c = countersMod.createSyncCounters();
  assert.equal(c.h2h.neverMet, 0);
  assert.equal(c.shots.duplicates, 0);
  assert.equal(c.odds.lane1.ttlFreshSkipped, 0);
  assert.equal(c.stage4.engineCpuMs, 0);
  assert.equal(c.backfill.leaguesCrawled, 0);
  assert.deepEqual(c.vzip.champs, []);
  c.h2h.lacking = 3;
  c.h2h.neverMet = 2;
  c.h2h.failed = 1;
  c.shots.targets = 5;
  c.shots.duplicates = 2;
  const snap = countersMod.snapshotSyncCounters(c);
  // No internal Sets leak into the persisted snapshot.
  assert.equal(JSON.parse(JSON.stringify(snap)).h2h.neverMet, 2);
  assert.equal('seenShotTargetIds' in snap, false);
  const before = { 'www.flashscore.com': { requests: 10, rateLimited429: 1 } };
  const after = {
    'www.flashscore.com': { requests: 13, rateLimited429: 1 },
    'melbet.com': { requests: 4, rateLimited429: 2 },
  };
  const diff = countersMod.diffRequestStats(before, after);
  assert.deepEqual(diff['www.flashscore.com'], { requests: 3, rateLimited429: 0 });
  assert.deepEqual(diff['melbet.com'], { requests: 4, rateLimited429: 2 });
  const lines = countersMod.formatSyncCounterLines(snap);
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters H2H:')), 'H2H line must be greppable');
  assert.ok(lines.some((l: string) => l.includes('never-met 2')), 'H2H line must carry the never-met split');
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters Shots:')));
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters Stage4:')));
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters Odds:')));
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters Requests:')));
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters Backfill:')));
  assert.ok(lines.some((l: string) => l.startsWith('Sync counters VZip:')));
});

// --- Item 6: backfill crawl size ---
//
// NOTE: this test runs before any test that saves upcoming fixtures
// (the Stage 4 test below does, via recalculate) — the archive crawl
// targets come from the stored upcoming set, so it must see an empty
// one. The DELETE below makes that deterministic regardless of order.

test('backfill: syncHistoricalData return carries the archive crawl size', async () => {
  const { sqliteClient, flashscoreScraperService, melbetOddsService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const melSvc: any = melbetOddsService;
  const origFeed = svc.fetchAndParseFeed;
  const origLeagues = melSvc.getActiveMelbetLeagues;
  svc.fetchAndParseFeed = async () => null;
  melSvc.getActiveMelbetLeagues = async () => [];
  try {
    sqliteClient.sqliteDb.prepare('DELETE FROM upcoming_fixtures').run();
    // Empty upcoming set: no under-covered leagues, so no archive
    // crawl happens — but the return shape must still carry the crawl
    // size (zeros).
    const res = await svc.syncHistoricalData(7, false, {
      skipUpcomingRefresh: true,
      skipStandings: true,
      shouldStop: () => false,
    });
    assert.equal(res.success, true);
    // OLD code: no archive size fields — these assertions fail.
    assert.equal(res.archiveLeaguesCrawled, 0, 'no under-covered leagues, no crawl');
    assert.equal(res.archiveMatchesFound, 0, 'no archive matches found');
    assert.equal(typeof res.matchesCount, 'number');
  } finally {
    svc.fetchAndParseFeed = origFeed;
    melSvc.getActiveMelbetLeagues = origLeagues;
  }
});

// --- Item 4: per-host request + 429 counts ---

test('limiter: pacedFetch counts request starts and 429s per host', async () => {
  const { HostRateLimiter } = await loadApp();
  let calls = 0;
  const fetchImpl = async (_url: string) => {
    calls++;
    if (calls === 1) {
      return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
    }
    return new Response('{}', { status: 200 });
  };
  const limiter = new HostRateLimiter({
    intervalMs: 1,
    jitterMax: 0,
    random: () => 0,
    sleep: async () => {},
  });
  const res = await limiter.pacedFetch('https://www.flashscore.com/feed', {}, { fetchImpl });
  assert.equal(res.status, 200);
  assert.equal(calls, 2, 'one 429 + one retry = two request starts');
  // OLD code: no getRequestStats — this assertion fails (not a function).
  const stats = limiter.getRequestStats();
  assert.deepEqual(
    stats['www.flashscore.com'],
    { requests: 2, rateLimited429: 1 },
    `expected 2 requests / 1 429 on the host, got ${JSON.stringify(stats)}`
  );
});

// --- Item 1: H2H miss/never-met split ---

test('H2H: empty feed counts never-met (not failed); marker hit skips the fetch', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) {
      fetchCount++;
      return EMPTY_H2H_FEED;
    }
    return null;
  };
  try {
    const counters = countersMod.createSyncCounters();
    const f = h2hFixture('fs_C1a00001', 'Quarrybank Rovers', 'Mossley Vale');
    const m1 = await svc.getMatchHeadToHead(f.id, f.homeTeam, f.awayTeam, { div: f.league, leagueName: f.leagueName, stage: f.stage }, counters);
    assert.equal(m1.matchesCount, 0, 'never-met pair returns the empty measurement');
    assert.equal(fetchCount, 1);
    assert.equal(counters.h2h.lacking, 1);
    assert.equal(counters.h2h.fetched, 1);
    // OLD code: no counters are recorded — these assertions fail.
    assert.equal(counters.h2h.neverMet, 1, 'proven-empty feed must count as never-met');
    assert.equal(counters.h2h.failed, 0, 'a successful empty feed is not a failure');
    assert.equal(counters.h2h.markerSkipped, 0);
    assert.ok(db.getNeverMetH2HMarker(f.homeTeam, f.awayTeam), 'marker must be written on a proven-empty feed');
    // Second consult (Stage 4 inline shape): marker fast path, no fetch.
    await svc.getMatchHeadToHead(f.id, f.homeTeam, f.awayTeam, { div: f.league, leagueName: f.leagueName, stage: f.stage }, counters);
    assert.equal(fetchCount, 1, 'marker hit must not re-fetch');
    assert.equal(counters.h2h.markerSkipped, 1);
    assert.equal(counters.h2h.neverMet, 2, 'marker hit counts as never-met, not failed');
    assert.equal(counters.h2h.failed, 0);
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

test('H2H: null feed counts failed (not never-met) and writes no marker', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) {
      fetchCount++;
      return null;
    }
    return null;
  };
  try {
    const counters = countersMod.createSyncCounters();
    const f = h2hFixture('fs_C1a00002', 'Wickham Albion', 'Netherfield Town');
    const m = await svc.getMatchHeadToHead(f.id, f.homeTeam, f.awayTeam, { div: f.league, leagueName: f.leagueName, stage: f.stage }, counters);
    assert.equal(m.matchesCount, 0);
    assert.equal(fetchCount, 1);
    assert.equal(counters.h2h.lacking, 1);
    assert.equal(counters.h2h.fetched, 1);
    assert.equal(counters.h2h.failed, 1, 'a failed/timeout fetch must count as failed');
    assert.equal(counters.h2h.neverMet, 0, 'an unproven feed must never count as never-met');
    assert.equal(db.getNeverMetH2HMarker(f.homeTeam, f.awayTeam), null, 'a failed fetch must not write a marker');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

// --- Item 8: H2H pairs whose history already exists in SQLite ---

test('H2H prefetch: pair with DB history counts withDbHistory (>=1 and >=3 buckets)', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) return EMPTY_H2H_FEED;
    return null;
  };
  try {
    // Two direct meetings: >=1 bucket only.
    db.insertHistoricalMatches([
      { id: 'cnt_hist_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-40), homeTeam: 'Dunmore City', awayTeam: 'Kestrel United', fthg: 2, ftag: 1, ftr: 'H' },
      { id: 'cnt_hist_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-90), homeTeam: 'Kestrel United', awayTeam: 'Dunmore City', fthg: 0, ftag: 0, ftr: 'D' },
    ]);
    // Four direct meetings: both buckets.
    db.insertHistoricalMatches([
      { id: 'cnt_hist_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-30), homeTeam: 'Falconbridge FC', awayTeam: 'Heronshaw Town', fthg: 1, ftag: 0, ftr: 'H' },
      { id: 'cnt_hist_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-60), homeTeam: 'Heronshaw Town', awayTeam: 'Falconbridge FC', fthg: 2, ftag: 2, ftr: 'D' },
      { id: 'cnt_hist_5', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-100), homeTeam: 'Falconbridge FC', awayTeam: 'Heronshaw Town', fthg: 3, ftag: 1, ftr: 'H' },
      { id: 'cnt_hist_6', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-130), homeTeam: 'Heronshaw Town', awayTeam: 'Falconbridge FC', fthg: 0, ftag: 1, ftr: 'A' },
    ]);
    const counters = countersMod.createSyncCounters();
    const fixtures = [
      h2hFixture('fs_C1a00003', 'Dunmore City', 'Kestrel United'),
      h2hFixture('fs_C1a00004', 'Falconbridge FC', 'Heronshaw Town'),
    ];
    const hydrated = await svc.prefetchH2HForUpcomingFixtures(fixtures, 0, 6, undefined, { counters });
    // OLD code: no counters are recorded — these assertions fail.
    assert.equal(counters.h2h.withDbHistory1Plus, 2, 'both pairs already have DB history');
    assert.equal(counters.h2h.withDbHistory3Plus, 1, 'only the 4-meeting pair reaches >=3');
    // Counts unchanged by the counters: the prefetch still hydrates
    // exactly what it hydrated without them (both pairs populate from
    // the DB supplement even though the remote feed is empty).
    assert.equal(hydrated, 2, 'both pairs must still hydrate from DB history');
    assert.equal(counters.h2h.populated, 2);
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

// --- Item 2: shots targets per sync ---

test('shots: same target in two chunk calls counts one duplicate; empty/not_found split', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'empty' };
  };
  try {
    // One finished match missing shots, involving Riverside Athletic.
    // (Team names must not contain fake-match words — e.g. "Shot"
    // trips the specials filter in isSpecialOrFakeMatch.)
    db.insertHistoricalMatches([
      { id: 'fs_hist_sh000001', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-2), homeTeam: 'Riverside Athletic', awayTeam: 'Harbour Town', fthg: 2, ftag: 1, ftr: 'H' },
    ]);
    const counters = countersMod.createSyncCounters();
    // Two chunks whose team sets both contain Riverside Athletic, so
    // the same missing-shots match is targeted once per chunk.
    const chunkA = [h2hFixture('fs_C1a00005', 'Riverside Athletic', 'Kingsmead FC')];
    const chunkB = [h2hFixture('fs_C1a00006', 'Watford Vale', 'Riverside Athletic')];
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const nA = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkA, 0, 6, opts);
    const nB = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkB, 0, 6, opts);
    assert.equal(nA, 0, 'empty feeds enrich nothing');
    assert.equal(nB, 0);
    // U2 (2027-01-02): the first chunk's empty feed writes a
    // negative marker, so the second chunk marker-skips the target
    // instead of re-fetching it — targets/empty now count the one
    // real fetch, and the saving is visible as markerSkipped.
    // (Before U2: targets 2, empty 2, no marker, fetched twice.)
    assert.equal(fetchCalls, 1, 'the empty feed must be fetched once, not once per chunk');
    assert.equal(counters.shots.targets, 1, 'the marked target never reaches the second chunk worker');
    assert.equal(counters.shots.duplicates, 0, 'nothing reaches the worker twice — the marker catches it first');
    assert.equal(counters.shots.empty, 1, 'only one empty fetch happened');
    assert.equal(counters.shots.notFound, 0, 'no feed came back not_found');
    assert.equal(counters.shots.markerSkipped, 1, 'the second chunk marker-skips the target');
    assert.equal(counters.shots.enriched, 0);
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('shots: a failed target in two chunk calls counts one duplicate and fetches once (U2 dedup)', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  // network_error writes no marker, so only the per-sync seen set
  // can stop the second chunk re-fetching this target.
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'network_error' };
  };
  try {
    db.insertHistoricalMatches([
      { id: 'fs_hist_sh000009', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-2), homeTeam: 'Brookfield United', awayTeam: 'Quarrybank FC', fthg: 2, ftag: 1, ftr: 'H' },
    ]);
    const counters = countersMod.createSyncCounters();
    const chunkA = [h2hFixture('fs_C1a00015', 'Brookfield United', 'Kingsmead FC')];
    const chunkB = [h2hFixture('fs_C1a00016', 'Watford Vale', 'Brookfield United')];
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const nA = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkA, 0, 6, opts);
    const nB = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkB, 0, 6, opts);
    assert.equal(nA, 0);
    assert.equal(nB, 0);
    assert.equal(fetchCalls, 1, 'the same target must be fetched once per sync');
    assert.equal(counters.shots.targets, 2, 'the target was attempted in both chunks');
    assert.equal(counters.shots.duplicates, 1, 'the second attempt is a cross-chunk duplicate');
    assert.equal(counters.shots.markerSkipped, 0, 'a failure writes no marker');
    assert.equal(counters.shots.enriched, 0);
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

// --- Item 5: odds TTL-fresh skip count ---

test('odds TTL: lane-1 skip counts ttlFreshSkipped; pass-2 re-fetch counts ttlFreshWouldSkip; counts unchanged', async () => {
  const { sqliteClient, db, melbetOddsService, countersMod } = await loadApp();
  const svc: any = melbetOddsService;
  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 10 * HOUR_MS).toISOString();
  // Fresh: saved just now; kickoff in 2 days -> 6h TTL -> within TTL.
  db.saveMatchOddsBatch([{ fixtureId: 'cnt_fresh_1', odds: q4Odds(nowIso) }]);
  // Stale: cached 10h ago; kickoff in 2 days -> 6h TTL -> expired.
  const staleJson = JSON.stringify(q4Odds(staleIso));
  sqliteClient.sqliteDb
    .prepare('INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at) VALUES (?, ?, ?)')
    .run('cnt_stale_1', staleJson, staleIso);

  const origTop = svc.getTopListingGames;
  const origFetch = svc.fetchMatchOdds;
  const fetchCalls: string[] = [];
  svc.getTopListingGames = async () => [];
  svc.fetchMatchOdds = async (matchId: string) => {
    fetchCalls.push(matchId);
    return null;
  };
  try {
    const fresh = q4Fixture('cnt_fresh_1', 'Alpha FC', 'Beta United');
    const stale = q4Fixture('cnt_stale_1', 'Gamma Town', 'Delta City');
    const counters = countersMod.createSyncCounters();
    // (a) Without counters: lane-1 behaviour is the Group 3 behaviour.
    const fetchedNoCounters = await svc.prefetchOddsForUpcomingFixtures(
      [fresh, stale],
      0,
      6,
      undefined,
      { ungated: true, honorOddsTtl: true, skipPredictionSync: true }
    );
    assert.deepEqual(fetchCalls, ['cnt_stale_1'], 'only the stale fixture may be fetched');
    assert.equal(fetchedNoCounters, 0);
    fetchCalls.length = 0;
    // (b) With counters: identical fetch behaviour, counters recorded.
    const fetchedWithCounters = await svc.prefetchOddsForUpcomingFixtures(
      [fresh, stale],
      0,
      6,
      undefined,
      { ungated: true, honorOddsTtl: true, skipPredictionSync: true, counters, counterLane: 'lane1' }
    );
    assert.deepEqual(fetchCalls, ['cnt_stale_1'], 'counters must not change which fixtures are fetched');
    assert.equal(fetchedWithCounters, fetchedNoCounters, 'counters must not change the fetched count');
    // OLD code: no counters are recorded — these assertions fail.
    assert.equal(counters.odds.lane1.ttlFreshSkipped, 1, 'the fresh fixture was skipped by the Q4 rule');
    assert.equal(counters.odds.lane1.ttlFreshWouldSkip, 0);
    // (c) Pass 2 without the TTL rule: the fresh fixture is re-fetched,
    // and the counter records that it WOULD have been skipped.
    fetchCalls.length = 0;
    await svc.prefetchOddsForUpcomingFixtures(
      [fresh],
      0,
      6,
      undefined,
      { ungated: true, skipPredictionSync: true, counters, counterLane: 'pass2' }
    );
    assert.deepEqual(fetchCalls, ['cnt_fresh_1'], 'without honorOddsTtl, ungated must re-fetch even fresh odds');
    assert.equal(counters.odds.pass2.ttlFreshWouldSkip, 1, 'pass 2 records the fixture the rule would have skipped');
    assert.equal(counters.odds.pass2.ttlFreshSkipped, 0);
    // Stored counts unchanged: the fresh fixture's odds are still
    // present (skipped because already current, not because dropped).
    const stillCached = db.getMatchOddsCache('cnt_fresh_1');
    assert.ok(stillCached, 'fresh cached odds must still be present after the skip');
    assert.equal(stillCached.homeOdds, 1.8);
  } finally {
    svc.getTopListingGames = origTop;
    svc.fetchMatchOdds = origFetch;
  }
});

// --- Item 3: engine CPU per fixture (Stage 4 timing split) ---

test('Stage 4: recalculate returns engine-CPU timing; counts unchanged across runs', async () => {
  const { ServerEngine, predictionsDb, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origFetch = svc.fetchFlashscoreFeed;
  let fetchCount = 0;
  svc.fetchFlashscoreFeed = async (path: string) => {
    if (String(path).startsWith('df_hh_1_')) {
      fetchCount++;
      return EMPTY_H2H_FEED;
    }
    return null;
  };
  try {
    const fixtures = [
      h2hFixture('fs_C1a00007', 'Stonebridge United', 'Thornfield Town'),
      h2hFixture('fs_C1a00008', 'Upton Park Rangers', 'Valewood City'),
      h2hFixture('fs_C1a00009', 'Wexford Athletic', 'Yarmouth Rovers'),
      h2hFixture('fs_C1a00010', 'Zetland FC', 'Ashford United'),
      h2hFixture('fs_C1a00011', 'Bramley Town', 'Cranbrook City'),
      h2hFixture('fs_C1a00012', 'Drayton FC', 'Eastham Rovers'),
    ];
    const ids = fixtures.map((f: any) => f.id);
    const countStored = () => {
      const stored = predictionsDb.getPredictionsByIds(ids);
      let n = 0;
      for (const id of ids) if (stored.get(id)?.prediction) n++;
      return n;
    };
    const counters = countersMod.createSyncCounters();
    const runOpts: any = {
      skipRemoteH2H: false, // as Stage 4 calls it
      alreadyClearedUpcoming: false,
      collectFixtures: false,
      shouldCancel: () => false,
      precomputedMatches: thinHistory,
      precomputedVolatilityRecords: [],
      precomputedLeagueRules: [],
      precomputedCalibrationProfile: null,
      counters,
    };
    const r1 = await ServerEngine.recalculateUpcomingFromDbInChunks(fixtures, 10, undefined, runOpts);
    assert.equal(countStored(), 6, 'first Stage 4 run must predict all 6 fixtures');
    assert.equal(fetchCount, 6, 'first run fetches H2H once per never-met pair');
    // OLD code: no timing is returned — these assertions fail.
    assert.ok(r1.timing, 'recalculate must return a timing split');
    assert.equal(r1.timing.fixtures, 6);
    assert.ok(r1.timing.engineCpuMs > 0, `engine CPU time must be > 0, got ${r1.timing.engineCpuMs}`);
    assert.ok(r1.timing.totalMs >= r1.timing.engineCpuMs, 'total must cover engine CPU');
    assert.equal(counters.h2h.neverMet, 6, 'Stage 4 inline H2H counts the never-met split too');
    assert.equal(counters.h2h.fetched, 6);
    await sleep(50);
    const r2 = await ServerEngine.recalculateUpcomingFromDbInChunks(fixtures, 10, undefined, runOpts);
    assert.equal(countStored(), 6, 'second Stage 4 run must still predict all 6 fixtures (counts unchanged)');
    assert.equal(fetchCount, 6, 'second run must not re-fetch the marked never-met pairs');
    assert.ok(r2.timing.engineCpuMs > 0, 'second run must also record engine CPU time');
    assert.equal(counters.h2h.markerSkipped, 6, 'second run consults go through the marker fast path');
    assert.equal(counters.h2h.fetched, 6, 'no new remote H2H fetches on the second run');
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
  }
});

// --- Item 7: VZip coverage per champ (shape now; harvest not built) ---

test('VZip: ChampZip success records a per-champ row; VZip fallback records vzip items', async () => {
  const { melbetOddsService, countersMod } = await loadApp();
  const svc: any = melbetOddsService;
  const origDetailed = svc.fetchMelbetJsonDetailed;
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    // Case A: GetChampZip succeeds with 2 real games.
    svc.fetchMelbetJsonDetailed = async (pathAndQuery: string) => {
      if (String(pathAndQuery).includes('GetChampZip')) {
        return {
          ok: true,
          status: 200,
          rateLimited: false,
          transient: false,
          data: {
            Value: {
              G: [
                { I: 101, O1: 'Team A', O2: 'Team B', S: nowSec + 3 * 86_400 },
                { I: 102, O1: 'Team C', O2: 'Team D', S: nowSec + 86_400 },
              ],
            },
          },
        };
      }
      return { ok: false, status: 500, rateLimited: false, transient: true, data: null };
    };
    const counters = countersMod.createSyncCounters();
    const resA = await svc.fetchAllGamesForChampionship(
      { LI: 777, LE: 'Test League', GC: 2 },
      undefined,
      counters
    );
    assert.equal(resA.games.length, 2);
    assert.equal(resA.usedChampZip, true);
    // OLD code: no counters are recorded — these assertions fail.
    assert.equal(counters.vzip.champs.length, 1, 'one per-champ VZip row must be recorded');
    const rowA = counters.vzip.champs[0];
    assert.equal(rowA.champId, 777);
    assert.equal(rowA.champZipGames, 2, 'ChampZip returned 2 games');
    assert.equal(rowA.vzipItems, 0, 'no VZip fallback was used');
    assert.equal(rowA.realGames, 2, 'both games carry two teams');
    assert.ok(rowA.horizonDays >= 2.9 && rowA.horizonDays <= 3.1, `horizon must be ~3 days, got ${rowA.horizonDays}`);

    // Case B: GetChampZip fails, VZip fallback returns 3 games.
    svc.fetchMelbetJsonDetailed = async (pathAndQuery: string) => {
      if (String(pathAndQuery).includes('GetChampZip')) {
        return { ok: false, status: 500, rateLimited: false, transient: true, data: null };
      }
      return {
        ok: true,
        status: 200,
        rateLimited: false,
        transient: false,
        data: {
          Value: [
            { I: 201, O1: 'Team E', O2: 'Team F', S: nowSec + 2 * 86_400 },
            { I: 202, O1: 'Team G', O2: 'Team H', S: nowSec + 86_400 },
            { I: 203, O1: 'Team I', O2: 'Team J', S: nowSec + 4 * 86_400 },
          ],
        },
      };
    };
    const resB = await svc.fetchAllGamesForChampionship(
      { LI: 778, LE: 'Fallback League', GC: 3 },
      undefined,
      counters
    );
    assert.equal(resB.games.length, 3);
    assert.equal(resB.usedChampZip, false);
    assert.equal(counters.vzip.champs.length, 2);
    const rowB = counters.vzip.champs[1];
    assert.equal(rowB.champZipGames, 0);
    assert.equal(rowB.vzipItems, 3, 'VZip fallback returned 3 items');
    assert.equal(rowB.realGames, 3);
    assert.ok(rowB.horizonDays >= 3.9 && rowB.horizonDays <= 4.1, `horizon must be ~4 days, got ${rowB.horizonDays}`);
  } finally {
    svc.fetchMelbetJsonDetailed = origDetailed;
  }
});
