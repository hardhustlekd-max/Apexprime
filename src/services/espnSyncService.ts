/**
 * ESPN SYNC — standings + history backfill from the ESPN unofficial API,
 * starting with the leagues missing archive/standings (the completeness
 * report's topMissingLeagues are exactly these: thin-archive leagues with
 * no standings table).
 *
 * How it runs (inside the Full Sync, Stage 3 Lane B, right after the
 * Flashscore standings step and before the H2H step, so the backfilled
 * history is already in `historical_matches` when H2H is derived from it):
 *   - Targets = canonical leagues with a confident ESPN slug, intersected
 *     with the Melbet-gated league set when the gate is active (same
 *     `onlyLeagueCodes` the standings step uses — ESPN fills data for
 *     matches the app already covers; it never bypasses the Melbet gate).
 *   - Ranked by deficit: leagues with NO standings table first, then
 *     thinnest archive (50 - archived), then most upcoming fixtures.
 *     A persisted rotation cursor round-robins the start point, so a
 *     sync cut short by its watchdog covers a different slice next time
 *     (same pattern as the Flashscore backfill/standings rotations).
 *   - Bounded per sync: 6 leagues in low-memory mode, 10 otherwise.
 *     One league = at most 3 requests (1 standings + up to 2 scoreboard
 *     calendar years), sequential, 15s timeout each.
 *   - Caching/TTL: standings once per league per day (24h); history once
 *     per league per season (7 days, same season). State lives in one
 *     app_settings JSON key (`espn_sync_state_v1`) — no new table.
 *   - A league ESPN does not serve (404/400) is recorded as unavailable
 *     for 30 days so rotation does not retry it every sync. Network /
 *     blocked / 5xx errors are NOT recorded as unavailable (retry next
 *     sync); 6 consecutive failures in a row (low-memory) trip a circuit
 *     breaker that stops the step cleanly.
 *   - Memory governor: `isMemoryPressured('critical')` is checked before
 *     each league; the step stops cleanly with partial progress kept.
 *   - Failure never fails the sync: every per-league error is caught,
 *     logged, and the step continues with the next league.
 *
 * What it fills: `league_standings` (standings pillar) and
 * `historical_matches` (depth pillar) via the existing writers. H2H needs
 * no new computation: the engine already derives H2H from
 * `historical_matches` (buildFallbackH2HFromHistoricalDb /
 * getDirectH2HHistoricalMatches), so backfilled history feeds the H2H
 * pillar through the existing path. ESPN team names are mapped onto the
 * app's known team names for the league (teamMatchScore >= 800, the
 * same confident threshold the cross-feed matcher uses); unmapped names
 * are stored verbatim and still match at read time through the fuzzy
 * team index. History rows already archived by Flashscore are skipped
 * via a (div, match_date) key lookup, so a match is never stored twice
 * under two ids (which would double-weight it in Elo / depth).
 *
 * Safety: a payload whose teams do not overlap the league's known teams
 * (< 50% mapping when >= 4 known teams exist) is discarded as a league
 * mismatch and the league is marked unavailable — this is the guard
 * against a wrong ESPN slug storing another competition's data under
 * this code. The slugs themselves were not live-verified (see
 * espnClient.ts); the guard is what makes an unverified slug safe.
 */

import { db } from '../core/db.js';
import { CANONICAL_LEAGUES } from '../core/canonicalLeagues.js';
import { getCurrentSeason } from '../core/dateUtils.js';
import { resolveEspnSlug } from '../core/espnLeagueSlugs.js';
import { teamMatchScore } from '../core/feedParser.js';
import { isMemoryPressured, runtimeConstraints } from '../core/runtimeProfile.js';
import { isScrapingEnabled } from '../core/scrapingGate.js';
import {
  calendarYearsForSeason,
  currentSeasonStartYear,
  EspnFetchError,
  fetchEspnScoreboardRaw,
  fetchEspnStandingsRaw,
  parseEspnScoreboard,
  parseEspnStandings,
  type EspnFetchImpl,
} from './espnClient.js';
import { HostDeferredError } from './hostRateLimiter.js';
import { loggerService } from './loggerService.js';
import type { HistoricalMatch } from '../core/types.js';

export const ESPN_SYNC_STATE_KEY = 'espn_sync_state_v1';
export const ESPN_STANDINGS_TTL_MS = 24 * 3600_000;
export const ESPN_HISTORY_TTL_MS = 7 * 24 * 3600_000;
export const ESPN_UNAVAILABLE_MS = 30 * 24 * 3600_000;
export const ESPN_MIN_ARCHIVE_THRESHOLD = 50;

export interface EspnSyncStateLeague {
  standingsAt?: number;
  historyAt?: number;
  historySeason?: string;
  unavailableUntil?: number;
  unavailableReason?: string;
}

export interface EspnSyncState {
  cursor: string | null;
  leagues: Record<string, EspnSyncStateLeague>;
}

export interface EspnSyncOptions {
  upcoming?: Array<{ league?: string; leagueName?: string; homeTeam?: string; awayTeam?: string }>;
  /** League codes (lower-cased) to restrict to. No current caller passes this (the Full Sync stopped on 2026-12-31). */
  onlyLeagueCodes?: Set<string>;
  maxLeaguesPerSync?: number;
  shouldStop?: () => boolean;
  /** Absolute timestamp the step must stop by. */
  deadlineAtMs?: number;
  fetchImpl?: EspnFetchImpl;
  nowMs?: number;
  /**
   * Full Sync (since the 2026-12-31 sync-gate removal): attempt EVERY
   * slug-mapped league (no max-leagues cap, no rotation cursor), ignore
   * the standings/history TTL fresh-skips and the 30-day unavailable
   * marks, no deadline, no consecutive-failure breaker. The
   * league-mismatch correctness guard and the critical-memory check
   * still apply.
   *
   * Q5 (2027-01-02): `honorFreshness` restores ONLY the freshness
   * rules inside an ungated run — the standings 24h / history 7d TTL
   * fresh-skips and the unavailable guard — without giving up the
   * ungated shape (no deadline, no cap, no breaker, no cursor move).
   * A league whose ESPN data is fresh is skipped because it is
   * already present and current; a stale or unavailable league is
   * still attempted/honoured as before.
   */
  ungated?: boolean;
  /** Q5: in an ungated (Full Sync) run, apply the TTL fresh-skips
   * and the unavailable guard instead of ignoring them. */
  honorFreshness?: boolean;
}

export interface EspnSyncResult {
  leaguesAttempted: number;
  standingsSaved: number;
  standingsSkippedFresh: number;
  historyInserted: number;
  historySkippedFresh: number;
  skippedUnavailable: number;
  errors: string[];
}

export interface EspnTargetLeague {
  code: string;
  name: string;
  country: string;
  espnSlug: string;
  missingStandings: boolean;
  archiveCount: number;
  upcomingCount: number;
}

export function loadEspnSyncState(): EspnSyncState {
  try {
    const raw = db.getAppSettingJson<EspnSyncState>(ESPN_SYNC_STATE_KEY);
    if (raw && typeof raw === 'object') {
      return { cursor: typeof raw.cursor === 'string' ? raw.cursor : null, leagues: raw.leagues && typeof raw.leagues === 'object' ? raw.leagues : {} };
    }
  } catch {
    // Corrupt state: start fresh rather than failing the sync.
  }
  return { cursor: null, leagues: {} };
}

export function saveEspnSyncState(state: EspnSyncState): void {
  try {
    db.setAppSettingJson(ESPN_SYNC_STATE_KEY, state);
  } catch {
    // State is a cache/rotation aid; a failed write must not fail the sync.
  }
}

/**
 * Fraction of ESPN team names that confidently map (>= 800) onto a known
 * team name for the league. 1 when there are no known names to check
 * against (nothing to validate — caller decides whether to trust it).
 */
export function espnTeamOverlapFraction(espnNames: string[], knownNames: string[]): number {
  const names = espnNames.map((n) => String(n || '').trim()).filter(Boolean);
  if (names.length === 0 || knownNames.length === 0) return 1;
  let mapped = 0;
  for (const espnName of names) {
    let best = 0;
    for (const known of knownNames) {
      const s = teamMatchScore(known, espnName);
      if (s > best) best = s;
      if (best >= 1000) break;
    }
    if (best >= 800) mapped++;
  }
  return mapped / names.length;
}

/**
 * Rank + rotate ESPN target leagues: standings-missing first, then
 * thinnest archive, then most upcoming fixtures; start after the
 * persisted cursor (wrap-around), take at most `maxLeagues`.
 */
export function selectEspnTargets(
  candidates: EspnTargetLeague[],
  cursor: string | null,
  maxLeagues: number
): EspnTargetLeague[] {
  const ranked = [...candidates].sort(
    (a, b) =>
      Number(b.missingStandings) - Number(a.missingStandings) ||
      (ESPN_MIN_ARCHIVE_THRESHOLD - b.archiveCount) - (ESPN_MIN_ARCHIVE_THRESHOLD - a.archiveCount) ||
      b.upcomingCount - a.upcomingCount ||
      a.code.localeCompare(b.code)
  );
  if (ranked.length === 0 || maxLeagues <= 0) return [];
  let start = 0;
  if (cursor) {
    const idx = ranked.findIndex((l) => l.code.toLowerCase() === cursor.toLowerCase());
    if (idx >= 0) start = (idx + 1) % ranked.length;
  }
  const rotated: EspnTargetLeague[] = [];
  for (let i = 0; i < ranked.length; i++) rotated.push(ranked[(start + i) % ranked.length]);
  return rotated.slice(0, maxLeagues);
}

function isFresh(ts: number | undefined, ttlMs: number, nowMs: number): boolean {
  return typeof ts === 'number' && Number.isFinite(ts) && nowMs - ts < ttlMs;
}

export async function syncEspnLeagues(options: EspnSyncOptions = {}): Promise<EspnSyncResult> {
  const result: EspnSyncResult = {
    leaguesAttempted: 0,
    standingsSaved: 0,
    standingsSkippedFresh: 0,
    historyInserted: 0,
    historySkippedFresh: 0,
    skippedUnavailable: 0,
    errors: [],
  };
  const nowMs = options.nowMs ?? Date.now();
  const shouldStop = options.shouldStop ?? (() => false);
  // Ungated (Full Sync): no deadline, no max-leagues cap, no breaker.
  const ungated = options.ungated ?? false;
  // Q5: in an ungated run the freshness rules (TTL fresh-skips +
  // unavailable guard) apply only when the caller restores them via
  // honorFreshness; a gated run always applies them.
  const honorFreshness = options.honorFreshness ?? false;
  const freshnessApplies = !ungated || honorFreshness;
  const deadlineAtMs = ungated ? Number.POSITIVE_INFINITY : (options.deadlineAtMs ?? nowMs + 10 * 60 * 1000);
  const maxLeagues = ungated
    ? Number.POSITIVE_INFINITY
    : (options.maxLeaguesPerSync ?? (runtimeConstraints.isLowMemoryMode ? 6 : 10));
  const maxConsecutiveFailures = ungated
    ? Number.POSITIVE_INFINITY
    : runtimeConstraints.isLowMemoryMode
      ? 6
      : 10;
  const season = getCurrentSeason();
  // Standings take the season START year: ESPN numbers soccer seasons
  // by the year they start (2026 = 2026-27). The old code sent the END
  // year (2027), which asks for the not-yet-started 2027-28 table —
  // every team played 0, so parseEspnStandings rejected it with
  // 'no_played' and 0 standings were ever saved. The scoreboard/history
  // path is unaffected (calendar years via calendarYearsForSeason).
  const seasonStartYear = currentSeasonStartYear();

  if (!isScrapingEnabled()) return result;
  if (shouldStop() || Date.now() >= deadlineAtMs) return result;

  const state = loadEspnSyncState();
  const upcoming = options.upcoming ?? [];
  const onlyLeagueCodes = options.onlyLeagueCodes;

  // Known team names per league (from the upcoming fixtures in memory) —
  // used to map ESPN names onto app names and to validate the league.
  const knownNamesByCode = new Map<string, string[]>();
  const upcomingCountByCode = new Map<string, number>();
  for (const f of upcoming) {
    const code = String(f.league || '').toLowerCase().trim();
    if (!code) continue;
    upcomingCountByCode.set(code, (upcomingCountByCode.get(code) ?? 0) + 1);
    const arr = knownNamesByCode.get(code) ?? [];
    for (const n of [f.homeTeam, f.awayTeam]) {
      const t = String(n || '').trim();
      if (t && !arr.includes(t)) arr.push(t);
    }
    knownNamesByCode.set(code, arr);
  }

  let histCountMap: Map<string, number>;
  try {
    histCountMap = db.getLeagueRegistryMatchCountMap();
  } catch {
    histCountMap = new Map();
  }

  const candidates: EspnTargetLeague[] = [];
  for (const league of CANONICAL_LEAGUES) {
    if (league.unpredictable) continue;
    const espnSlug = resolveEspnSlug(league.code);
    if (!espnSlug) continue;
    const codeLower = league.code.toLowerCase();
    if (onlyLeagueCodes && !onlyLeagueCodes.has(codeLower)) continue;
    const leagueState = state.leagues[codeLower];
    // Ungated (Full Sync) without honorFreshness: unavailable marks
    // are ignored — the league is attempted anyway. With Q5
    // honorFreshness (or any gated run) the mark is honoured.
    if (freshnessApplies && leagueState?.unavailableUntil && nowMs < leagueState.unavailableUntil) {
      result.skippedUnavailable++;
      continue;
    }
    let missingStandings = true;
    try {
      missingStandings = !db.getLeagueStandings(league.code);
    } catch {
      missingStandings = true;
    }
    candidates.push({
      code: league.code,
      name: league.name,
      country: league.country,
      espnSlug,
      missingStandings,
      archiveCount: histCountMap.get(codeLower) ?? 0,
      upcomingCount: upcomingCountByCode.get(codeLower) ?? 0,
    });
  }

  // Ungated (Full Sync): no rotation cursor, no cap — every candidate,
  // in ranked order.
  const targets = selectEspnTargets(candidates, ungated ? null : state.cursor, maxLeagues);
  let consecutiveFailures = 0;
  // Per-host pacing deferral: a HostDeferredError (ESPN Retry-After >
  // 600 s) stops the whole ESPN lane — the remaining leagues are retried
  // on the next sync, not churned through while the host is paused.
  let espnDeferred: HostDeferredError | null = null;

  for (const target of targets) {
    if (shouldStop() || Date.now() >= deadlineAtMs) break;
    if (isMemoryPressured('critical')) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'EspnSync',
        message: 'ESPN sync stopped: critical memory pressure (partial progress kept)',
      });
      break;
    }
    if (consecutiveFailures >= maxConsecutiveFailures) {
      loggerService.addLog({
        level: 'WARN',
        category: 'SCRAPER',
        source: 'EspnSync',
        message: `ESPN sync stopped: ${consecutiveFailures} consecutive failures (circuit breaker)`,
      });
      break;
    }

    const codeLower = target.code.toLowerCase();
    const leagueState: EspnSyncStateLeague = state.leagues[codeLower] ?? {};
    state.leagues[codeLower] = leagueState;
    result.leaguesAttempted++;
    const knownNames = knownNamesByCode.get(codeLower) ?? [];

    // ---- Standings (1 request, 24h TTL) ----
    // Ungated (Full Sync) without honorFreshness: the TTL fresh-skip
    // is ignored — re-fetch. With Q5 honorFreshness (or any gated
    // run) a table saved <24h ago is kept, not re-fetched.
    if (freshnessApplies && isFresh(leagueState.standingsAt, ESPN_STANDINGS_TTL_MS, nowMs)) {
      result.standingsSkippedFresh++;
    } else {
      try {
        const raw = await fetchEspnStandingsRaw(target.espnSlug, seasonStartYear, options.fetchImpl);
        const parsed = parseEspnStandings(raw, {
          leagueCode: target.code,
          leagueName: target.name,
          country: target.country,
          season,
          knownNames,
        });
        if (!parsed.table) {
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'EspnSync',
            message: `ESPN standings skipped for ${target.code}: ${parsed.skippedReason ?? 'no table'}`,
          });
        } else {
          // League-mismatch guard on the PRE-mapping ESPN names: if the
          // teams ESPN returns do not overlap the league's known teams,
          // this slug is a different competition — discard, do not store.
          const overlap = espnTeamOverlapFraction(parsed.espnTeamNames ?? [], knownNames);
          if (knownNames.length >= 4 && overlap < 0.5) {
            leagueState.unavailableUntil = nowMs + ESPN_UNAVAILABLE_MS;
            leagueState.unavailableReason = 'league_mismatch';
            result.errors.push(`${target.code}: standings team overlap ${overlap.toFixed(2)} < 0.50 — discarded as league mismatch`);
            loggerService.addLog({
              level: 'WARN',
              category: 'SCRAPER',
              source: 'EspnSync',
              message: `ESPN standings discarded for ${target.code}: team overlap ${overlap.toFixed(2)} < 0.50 (league mismatch)`,
            });
          } else {
            db.saveLeagueStandings(parsed.table, undefined, undefined, undefined, 'ESPN');
            leagueState.standingsAt = nowMs;
            result.standingsSaved++;
          }
        }
        consecutiveFailures = 0;
      } catch (err: any) {
        if (err instanceof HostDeferredError) {
          espnDeferred = err;
          break;
        }
        const outcome = handleEspnError(err, target.code, leagueState, nowMs, result);
        if (outcome === 'failed') consecutiveFailures++;
        else consecutiveFailures = 0;
      }
    }

    // ---- History backfill (up to 2 scoreboard requests, 7-day TTL) ----
    // Ungated (Full Sync) without honorFreshness: the TTL fresh-skip
    // and the unavailable guard are ignored — re-fetch. With Q5
    // honorFreshness (or any gated run) history saved <7d ago for
    // this season is kept, and an unavailable league is not fetched.
    if (freshnessApplies && isFresh(leagueState.historyAt, ESPN_HISTORY_TTL_MS, nowMs) && leagueState.historySeason === season) {
      result.historySkippedFresh++;
    } else if (!freshnessApplies || !leagueState.unavailableUntil || nowMs >= leagueState.unavailableUntil) {
      try {
        const years = calendarYearsForSeason(season);
        const seasonStartDate = `${years[0]}-07-01`;
        const collected: HistoricalMatch[] = [];
        const collectedEspnNames = new Set<string>();
        let hitLimit = false;
        for (const year of years) {
          if (shouldStop() || Date.now() >= deadlineAtMs) break;
          const raw = await fetchEspnScoreboardRaw(target.espnSlug, String(year), options.fetchImpl);
          const parsed = parseEspnScoreboard(raw, { leagueCode: target.code, leagueName: target.name, knownNames });
          if (parsed.hitLimit) hitLimit = true;
          for (const n of parsed.espnTeamNames ?? []) collectedEspnNames.add(n);
          collected.push(...parsed.matches);
        }
        if (hitLimit) {
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'EspnSync',
            message: `ESPN scoreboard hit the ${500} limit for ${target.code} — season may be truncated`,
          });
        }
        // League-mismatch guard on the PRE-mapping ESPN team names.
        const overlap = espnTeamOverlapFraction(Array.from(collectedEspnNames), knownNames);
        if (knownNames.length >= 4 && collected.length > 0 && overlap < 0.5) {
          leagueState.unavailableUntil = nowMs + ESPN_UNAVAILABLE_MS;
          leagueState.unavailableReason = 'league_mismatch';
          result.errors.push(`${target.code}: history team overlap ${overlap.toFixed(2)} < 0.50 — discarded as league mismatch`);
          loggerService.addLog({
            level: 'WARN',
            category: 'SCRAPER',
            source: 'EspnSync',
            message: `ESPN history discarded for ${target.code}: team overlap ${overlap.toFixed(2)} < 0.50 (league mismatch)`,
          });
        } else if (collected.length > 0) {
          const existingKeys = db.getHistoricalMatchKeysForLeague(target.code, seasonStartDate);
          const fresh = collected.filter((m) => {
            const key = `${m.matchDate}|${m.homeTeam.toLowerCase()}|${m.awayTeam.toLowerCase()}`;
            return !existingKeys.has(key);
          });
          if (fresh.length > 0) {
            const inserted = db.insertHistoricalMatches(fresh);
            result.historyInserted += inserted;
          }
          leagueState.historyAt = nowMs;
          leagueState.historySeason = season;
        } else {
          // No finished matches at all for the season (not-yet-started
          // league, or ESPN has nothing): do not mark unavailable, just
          // record the attempt time so we do not hammer it every sync.
          leagueState.historyAt = nowMs;
          leagueState.historySeason = season;
        }
        consecutiveFailures = 0;
      } catch (err: any) {
        if (err instanceof HostDeferredError) {
          espnDeferred = err;
          break;
        }
        const outcome = handleEspnError(err, target.code, leagueState, nowMs, result);
        if (outcome === 'failed') consecutiveFailures++;
        else consecutiveFailures = 0;
      }
    }

    // Ungated (Full Sync): do not move the rotation cursor — the
    // ungated run must not change where the next gated run resumes.
    if (!ungated) state.cursor = target.code;
    saveEspnSyncState(state);
  }

  if (espnDeferred) {
    loggerService.addLog({
      level: 'WARN',
      category: 'SCRAPER',
      source: 'EspnSync',
      message: `ESPN sync deferred: ${espnDeferred.host} demanded Retry-After ${Math.round(espnDeferred.retryAfterMs / 1000)}s (> 600s) — remaining leagues retried on the next sync`,
    });
  }

  loggerService.addLog({
    level: 'INFO',
    category: 'SCRAPER',
    source: 'EspnSync',
    message:
      `ESPN sync: ${result.standingsSaved} standings saved, ${result.historyInserted} history matches inserted ` +
      `across ${result.leaguesAttempted} leagues (${result.standingsSkippedFresh} standings fresh, ` +
      `${result.historySkippedFresh} history fresh, ${result.skippedUnavailable} unavailable)` +
      (result.errors.length > 0 ? `; errors: ${result.errors.slice(0, 3).join(' | ')}` : ''),
  });
  return result;
}

/**
 * Map an ESPN fetch error onto sync bookkeeping. 404/400 = ESPN does not
 * serve this league (or the request is wrong): record unavailable for 30
 * days so rotation stops retrying it. Blocked/network/5xx/invalid JSON =
 * transient: log and retry next sync, no unavailable mark.
 * Returns 'unavailable' when the league was marked, 'failed' otherwise.
 */
function handleEspnError(
  err: any,
  code: string,
  leagueState: EspnSyncStateLeague,
  nowMs: number,
  result: EspnSyncResult
): 'unavailable' | 'failed' {
  const kind = err instanceof EspnFetchError ? err.kind : 'network';
  const message = err?.message || String(err);
  if (kind === 'not_found' || kind === 'bad_request') {
    leagueState.unavailableUntil = nowMs + ESPN_UNAVAILABLE_MS;
    leagueState.unavailableReason = kind === 'not_found' ? 'not_on_espn' : 'bad_request';
    result.skippedUnavailable++;
    loggerService.addLog({
      level: 'WARN',
      category: 'SCRAPER',
      source: 'EspnSync',
      message: `ESPN does not serve ${code} (${kind}) — marked unavailable for 30 days`,
    });
    return 'unavailable';
  }
  result.errors.push(`${code}: ${message}`);
  loggerService.addLog({
    level: 'WARN',
    category: 'SCRAPER',
    source: 'EspnSync',
    message: `ESPN fetch failed for ${code}: ${message}`,
  });
  return 'failed';
}
