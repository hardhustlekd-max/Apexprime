/**
 * FULL SYNC SPEED — PHASE 1 PER-LANE COUNTERS (2027-01-02).
 *
 * Spec: FULL_SYNC_SPEED_ANALYSIS.md §9 + FULL_SYNC_UNDER_10_MIN.md §7
 * ("What still needs measuring"). Observation only — no behaviour
 * change. These counters size the medium changes (U2 shots markers,
 * U3 H2H local-derivation) and verify the U6 incremental model later.
 *
 * Rules this module enforces:
 * - Counters only: no extra requests, no extra stored rows beyond the
 *   small per-sync summary (log lines + the job's `stats` object,
 *   which already persists to `sync_jobs.stats_json`).
 * - One `SyncCounters` object per Full Sync job, created by
 *   SyncJobService and threaded into the lanes via their existing
 *   options arguments. Services never create one themselves; a missing
 *   counters argument means "do not count" (all other callers).
 * - Per-lane per-host request counts come from the limiter, not from
 *   threading a lane tag through every fetch: SyncJobService snapshots
 *   `sharedHostRateLimiter.getRequestStats()` at each lane boundary
 *   and diffs. That attribution is exact in practice for Stage 3 —
 *   each lane uses distinct hosts (Melbet origins / Flashscore www +
 *   ninja / ESPN), and Lane B's sub-lanes run strictly serially — so
 *   a lane's window diff is that lane's traffic, plus at most stray
 *   hydration-worker requests if one ticks mid-sync.
 * - This module imports nothing from the app (pure types + helpers),
 *   so services and the engine can import it with no cycle risk.
 */

export interface HostRequestStats {
  requests: number;
  rateLimited429: number;
}

export type RequestStatsByHost = Record<string, HostRequestStats>;

export interface H2HCounters {
  /** Fixtures lacking populated H2H consulted (prefetch + Stage 4 inline). */
  lacking: number;
  /** Remote df_hh_1_ fetches attempted. */
  fetched: number;
  /** Consultations that ended with a populated measurement. */
  populated: number;
  /** Consultations that ended proven never-met (M1 marker hit, or a
   * successful feed that carried no meetings). */
  neverMet: number;
  /** Consultations that ended empty because the fetch failed/timed out. */
  failed: number;
  /** Consultations that ended empty with neither a proof nor a failure
   * (no Flashscore id, or an unparseable feed). */
  unresolved: number;
  /** Consultations short-circuited by an M1 never-met marker. */
  markerSkipped: number;
  /** Remote-prefetch candidates whose pair already has >=1 direct
   * meeting in historical_matches (U3 local-derivation sizing). */
  withDbHistory1Plus: number;
  /** Same, with >=3 direct meetings. */
  withDbHistory3Plus: number;
}

export interface ShotsCounters {
  /** Missing-shots targets attempted (incl. cross-chunk repeats). */
  targets: number;
  /** Feeds that answered but carried no shot data. */
  empty: number;
  /** Feeds that 404'd. */
  notFound: number;
  /** Targets already attempted in an earlier chunk of this sync. */
  duplicates: number;
  /** Targets whose shots were actually enriched. */
  enriched: number;
  /** Targets skipped by a live U2 empty-shots marker (no fetch). */
  markerSkipped: number;
}

export interface OddsTtlCounters {
  /** Fixtures skipped by the Q4 honorOddsTtl rule (fresh cached odds). */
  ttlFreshSkipped: number;
  /** Fixtures an ungated run re-fetched DESPITE fresh cached odds —
   * i.e. how many the Q4 rule would have skipped had it been on. */
  ttlFreshWouldSkip: number;
}

export interface OddsCounters {
  lane1: OddsTtlCounters;
  pass2: OddsTtlCounters;
}

export interface Stage4Timing {
  /** Wall time of the whole prediction run (ms). */
  totalMs: number;
  /** Time inside the synchronous predict call, summed (ms). */
  engineCpuMs: number;
  /** Time awaiting inline remote H2H fetches, summed (ms). */
  h2hWaitMs: number;
  /** Fixtures the run attempted (predicted + skipped). */
  fixtures: number;
}

export interface EspnCounters {
  leaguesAttempted: number;
  standingsSaved: number;
  standingsSkippedFresh: number;
  historyInserted: number;
  historySkippedFresh: number;
  skippedUnavailable: number;
}

export interface StandingsCounters {
  attempted: number;
  saved: number;
  skippedFresh: number;
}

export interface BackfillCounters {
  /** Leagues archive-crawled (Stage 2 crawl + backfill task). */
  leaguesCrawled: number;
  /** New historical matches the crawls found. */
  newMatches: number;
  /** Leagues skipped by a live U4 archive-empty marker (no crawl). */
  markerSkipped: number;
}

export interface VzipChampRow {
  champId: number;
  champName: string;
  /** Melbet GC: games the champ is expected to hold. */
  expectedGames: number;
  /** Games returned by GetChampZip (0 when the VZip fallback ran). */
  champZipGames: number;
  /** Items returned by the Get1x2_VZip fallback (0 on the ChampZip path). */
  vzipItems: number;
  /** Returned games carrying two team names (a "real game" proxy). */
  realGames: number;
  /** VZip payload hit the ~50-item truncation flag. */
  truncated: boolean;
  /** Days from now to the latest kickoff in the returned games. */
  horizonDays: number;
  /** The champ fetch failed on every attempt (no games returned). */
  failed: boolean;
}

export interface VzipCounters {
  /** One row per champ whose fetch returned data. The U1 harvest does
   * not exist yet, so vzipItems is 0 for every ChampZip champ and only
   * the GetChampZip-fallback champs carry VZip items — that is the
   * shape the harvest will fill, not a measurement gap. */
  champs: VzipChampRow[];
}

export interface SyncCounters {
  h2h: H2HCounters;
  shots: ShotsCounters;
  odds: OddsCounters;
  stage4: Stage4Timing;
  espn: EspnCounters;
  standings: StandingsCounters;
  backfill: BackfillCounters;
  vzip: VzipCounters;
  requests: {
    /** Per-lane window diffs from the limiter (see module header). */
    byLane: Record<string, RequestStatsByHost>;
    /** Whole-job diff (exact: snapshot at job start vs job end). */
    total: RequestStatsByHost;
  };
  /**
   * Internal: shot target ids already attempted in this sync, for the
   * cross-chunk duplicate count. Excluded from the snapshot — it is
   * bookkeeping, not a counter.
   */
  seenShotTargetIds: Set<string>;
}

/** The persisted shape: SyncCounters minus the internal id set. */
export type SyncCountersSnapshot = Omit<SyncCounters, 'seenShotTargetIds'>;

export function createSyncCounters(): SyncCounters {
  return {
    h2h: {
      lacking: 0,
      fetched: 0,
      populated: 0,
      neverMet: 0,
      failed: 0,
      unresolved: 0,
      markerSkipped: 0,
      withDbHistory1Plus: 0,
      withDbHistory3Plus: 0,
    },
    shots: { targets: 0, empty: 0, notFound: 0, duplicates: 0, enriched: 0, markerSkipped: 0 },
    odds: {
      lane1: { ttlFreshSkipped: 0, ttlFreshWouldSkip: 0 },
      pass2: { ttlFreshSkipped: 0, ttlFreshWouldSkip: 0 },
    },
    stage4: { totalMs: 0, engineCpuMs: 0, h2hWaitMs: 0, fixtures: 0 },
    espn: {
      leaguesAttempted: 0,
      standingsSaved: 0,
      standingsSkippedFresh: 0,
      historyInserted: 0,
      historySkippedFresh: 0,
      skippedUnavailable: 0,
    },
    standings: { attempted: 0, saved: 0, skippedFresh: 0 },
    backfill: { leaguesCrawled: 0, newMatches: 0, markerSkipped: 0 },
    vzip: { champs: [] },
    requests: { byLane: {}, total: {} },
    seenShotTargetIds: new Set<string>(),
  };
}

/** JSON-safe copy for the log details + the job's `stats` object. */
export function snapshotSyncCounters(c: SyncCounters): SyncCountersSnapshot {
  const { seenShotTargetIds: _seen, ...rest } = c;
  void _seen;
  return JSON.parse(JSON.stringify(rest)) as SyncCountersSnapshot;
}

/**
 * Per-host delta between two limiter snapshots. Hosts that appear in
 * only one snapshot count from zero; negative deltas (a stats reset
 * between snapshots) clamp to zero.
 */
export function diffRequestStats(
  before: RequestStatsByHost,
  after: RequestStatsByHost
): RequestStatsByHost {
  const out: RequestStatsByHost = {};
  const hosts = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const host of hosts) {
    const b = before?.[host] ?? { requests: 0, rateLimited429: 0 };
    const a = after?.[host] ?? { requests: 0, rateLimited429: 0 };
    out[host] = {
      requests: Math.max(0, a.requests - b.requests),
      rateLimited429: Math.max(0, a.rateLimited429 - b.rateLimited429),
    };
  }
  return out;
}

function formatHostStats(stats: RequestStatsByHost): string {
  const hosts = Object.keys(stats || {}).sort();
  if (hosts.length === 0) return 'no requests';
  return hosts
    .map((h) => `${h}: ${stats[h].requests} req, ${stats[h].rateLimited429} 429`)
    .join('; ');
}

/**
 * Short greppable log lines, one per lane summary. Emitted by
 * SyncJobService at job completion (and on failure, for the partial
 * counts). The full snapshot rides in the log `details` and in the
 * job's `stats.syncCounters`.
 */
export function formatSyncCounterLines(s: SyncCountersSnapshot): string[] {
  const avgCpuMs =
    s.stage4.fixtures > 0 ? (s.stage4.engineCpuMs / s.stage4.fixtures).toFixed(1) : '0.0';
  const vzipItems = s.vzip.champs.reduce((sum, r) => sum + r.vzipItems, 0);
  const vzipHorizon = s.vzip.champs.reduce((max, r) => Math.max(max, r.horizonDays), 0);
  const lines = [
    `Sync counters H2H: lacking ${s.h2h.lacking}, fetched ${s.h2h.fetched}, populated ${s.h2h.populated}, never-met ${s.h2h.neverMet}, failed ${s.h2h.failed}, unresolved ${s.h2h.unresolved}, marker-skipped ${s.h2h.markerSkipped}, with-DB-history ${s.h2h.withDbHistory1Plus} (>=1), ${s.h2h.withDbHistory3Plus} (>=3)`,
    `Sync counters Shots: targets ${s.shots.targets}, empty ${s.shots.empty}, not_found ${s.shots.notFound}, duplicates ${s.shots.duplicates}, enriched ${s.shots.enriched}, marker-skipped ${s.shots.markerSkipped}`,
    `Sync counters Stage4: total ${s.stage4.totalMs}ms, engine CPU ${s.stage4.engineCpuMs}ms (${avgCpuMs}ms/fixture), H2H wait ${s.stage4.h2hWaitMs}ms, fixtures ${s.stage4.fixtures}`,
    `Sync counters Odds: lane1 TTL-fresh skipped ${s.odds.lane1.ttlFreshSkipped} (would-skip ${s.odds.lane1.ttlFreshWouldSkip}); pass2 TTL-fresh skipped ${s.odds.pass2.ttlFreshSkipped} (would-skip ${s.odds.pass2.ttlFreshWouldSkip})`,
    `Sync counters Backfill: leagues crawled ${s.backfill.leaguesCrawled}, new matches ${s.backfill.newMatches}, marker-skipped ${s.backfill.markerSkipped}`,
    `Sync counters VZip: champs ${s.vzip.champs.length}, vzip items ${vzipItems}, horizon max ${vzipHorizon}d${vzipItems === 0 ? ' (harvest not built; VZip only via ChampZip fallback)' : ''}`,
    `Sync counters Requests: ${formatHostStats(s.requests.total)}`,
  ];
  for (const lane of Object.keys(s.requests.byLane).sort()) {
    lines.push(`Sync counters Requests [${lane}]: ${formatHostStats(s.requests.byLane[lane])}`);
  }
  return lines;
}

/**
 * Record one per-champ VZip-coverage row. Upserts by champId so a
 * retried champ fetch (fetchAllGamesForChampionship runs up to 3
 * attempts) leaves one row — the final attempt's. `games` are the
 * returned games (ChampZip or VZip fallback); `usedChampZip` says
 * which source they came from. Horizon is the latest kickoff in the
 * returned games, in days from now.
 */
export function recordVzipChampRow(
  counters: SyncCounters | undefined,
  champ: { LI?: number; L?: string; LE?: string; GC?: number },
  games: Array<{ O1?: string; O2?: string; S?: number }>,
  usedChampZip: boolean,
  truncated: boolean,
  failed = false
): void {
  if (!counters) return;
  const nowSec = Math.floor(Date.now() / 1000);
  let maxS = 0;
  let realGames = 0;
  for (const g of games) {
    if (g.O1 && g.O2) realGames++;
    if (typeof g.S === 'number' && Number.isFinite(g.S) && g.S > maxS) maxS = g.S;
  }
  const row: VzipChampRow = {
    champId: typeof champ.LI === 'number' ? champ.LI : 0,
    champName: String(champ.LE || champ.L || ''),
    expectedGames: typeof champ.GC === 'number' ? champ.GC : 0,
    champZipGames: usedChampZip ? games.length : 0,
    vzipItems: usedChampZip ? 0 : games.length,
    realGames,
    truncated,
    horizonDays: maxS > 0 ? Math.round(((maxS - nowSec) / 86_400) * 10) / 10 : 0,
    failed,
  };
  const idx = counters.vzip.champs.findIndex((r) => r.champId === row.champId && row.champId !== 0);
  if (idx >= 0) counters.vzip.champs[idx] = row;
  else counters.vzip.champs.push(row);
}
