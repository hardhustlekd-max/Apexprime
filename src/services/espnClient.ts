/**
 * ESPN CLIENT — unofficial ESPN site API (no key, no docs, no SLA).
 *
 * Endpoints (verified against the sportsdataverse ESPN reference, the
 * ESPN API skill response schemas, and the ActorStack measured guide —
 * NOT by a live fetch: site.api.espn.com and sports.core.api.espn.com are
 * blocked by the browser policy in this environment, so the shapes below
 * are the documented raw shapes and every parser is defensive: a missing
 * or mistyped field skips that row, never throws):
 *
 *   Standings:  GET https://site.web.api.espn.com/apis/v2/sports/soccer/{slug}/standings?season={year}
 *                 (note /apis/v2/, NOT /apis/site/v2/ — the site/v2 path
 *                 returns only a link stub for standings)
 *   Scoreboard: GET https://site.web.api.espn.com/apis/site/v2/sports/soccer/{slug}/scoreboard?limit=500&dates={YYYY}
 *                 (`dates` takes ONE day YYYYMMDD or ONE calendar year
 *                 YYYY; a date RANGE answers HTTP 400, so a season is
 *                 read as its two calendar years)
 *   Teams:      GET https://site.web.api.espn.com/apis/site/v2/sports/soccer/{slug}/teams?limit=1000
 *   Team sched: GET https://site.web.api.espn.com/apis/site/v2/sports/soccer/{slug}/teams/{id}/schedule?season={year}
 *                 (not used: one request per team per season; the
 *                 scoreboard-by-year covers a league in 2 requests)
 *
 * HOST (changed 2026-12-31 — this was the live 0-standings / 0-history
 * failure): the client originally used site.api.espn.com, which is what
 * every reference above documents. On 2026-12-02 Akamai started
 * returning 403 Access Denied for EVERY request to that host from
 * server/cloud IPs, with any User-Agent (sports-ntfy commit b837ec9d79,
 * 2026-12-10; resenhazord2 PR #614, 2026-12-25 — "answers 403 to the
 * core and edge IPs, with any User-Agent, since at least 2026-12-24.
 * All 17 leagues failed at once"; MenuScores issue #36, tested
 * 2026-12-20). The same paths on site.web.api.espn.com still serve
 * identical JSON (200, from cloud nodes too), so that is now the
 * primary host. The old host is kept as a one-shot fallback: a 403 on
 * the web host retries the same path once on the site host, because
 * ESPN's host posture has already flipped once and may flip again.
 * A 404/400 never falls back — that is about the league, not the host.
 *
 * Raw shapes (documented):
 *   Standings: { children: [{ name, standings: { entries: [{ team: { id,
 *     displayName, shortDisplayName, abbreviation }, stats: [{ name, value }] }] } }] }
 *     — single-table leagues have one child; the flat
 *     { standings: { entries: [...] } } form is also accepted.
 *     Stat names are camelCase: wins, losses, ties, gamesPlayed, points,
 *     pointsFor, pointsAgainst, pointDifferential, rank, deductions.
 *   Scoreboard: { events: [{ id, date, season: { year, slug }, status:
 *     { type: { name, state, completed } }, competitions: [{ competitors:
 *     [{ homeAway: 'home'|'away', score: string|number, team: { id,
 *     displayName, shortDisplayName, abbreviation } }] }] }] }
 *     — `state` is 'pre' | 'in' | 'post'; only 'post' with both scores
 *     parsed is a finished match. Scores arrive as strings in soccer.
 *
 * Quirks the client handles (measured by third parties):
 *   - Akamai refuses browser-shaped User-Agents with HTML 403s; a plain
 *     `curl/8.0` agent is accepted. That is the agent used here. Since
 *     2026-12-02 the site host ALSO 403s that agent (and every agent)
 *     from server/cloud IPs regardless of headers — see HOST above —
 *     which is why the web host is primary with a site-host fallback.
 *   - ESPN sometimes labels JSON responses `text/plain`; the body is
 *     parsed as JSON regardless of content-type.
 *   - The standings endpoint answers a season it lacks with another
 *     season's table. We only ever ask for the CURRENT season, and we
 *     reject a table with no team played > 0 (a not-yet-started / wrong
 *     season table), so a substituted table cannot be stored as current.
 *
 * Licensing: UNOFFICIAL and UNLICENSED — same risk class as the app's
 * existing Flashscore/Melbet scraping (Disney's Terms of Use prohibit
 * automated extraction). ESPN is a secondary source only: it fills
 * standings/history where Flashscore is thin; Flashscore/Melbet stay
 * primary. This module never touches odds.
 */

import { getSeasonForDateStr, getCurrentSeason } from '../core/dateUtils.js';
import { teamMatchScore } from '../core/feedParser.js';
import { pacedFetch, HostDeferredError } from './hostRateLimiter.js';
import type { HistoricalMatch, LeagueStandingEntry, LeagueStandingTable } from '../core/types.js';

/** Primary ESPN host since 2026-12-31: site.api.espn.com 403s every request from server/cloud IPs since 2026-12-02 (see header). */
export const ESPN_SITE_BASE = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer';
export const ESPN_STANDINGS_BASE = 'https://site.web.api.espn.com/apis/v2/sports/soccer';
/** One-shot fallback host for a 403 on the web host (same paths, identical JSON). */
export const ESPN_SITE_FALLBACK_HOST = 'site.api.espn.com';
/** Akamai in front of ESPN refuses browser-shaped agents; curl/8.0 is accepted. */
export const ESPN_USER_AGENT = 'curl/8.0';
export const ESPN_FETCH_TIMEOUT_MS = 15_000;
export const ESPN_SCOREBOARD_LIMIT = 500;

export type EspnFetchErrorKind = 'not_found' | 'bad_request' | 'blocked' | 'network' | 'invalid_json' | 'http';

export class EspnFetchError extends Error {
  readonly kind: EspnFetchErrorKind;
  readonly status?: number;
  constructor(kind: EspnFetchErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'EspnFetchError';
    this.kind = kind;
    this.status = status;
  }
}

export type EspnFetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/** Season end-year for the current season ("2025/2026" -> 2026). */
export function currentSeasonEndYear(now = new Date()): number {
  const parts = getCurrentSeason().split('/');
  const end = Number.parseInt(parts[1] ?? '', 10);
  if (Number.isFinite(end)) return end;
  return now.getUTCFullYear();
}

/**
 * Season start-year for the current season ("2026/2027" -> 2026).
 * ESPN numbers soccer seasons by the year they START (2026 = 2026-27),
 * so this — not currentSeasonEndYear() — is the year the standings
 * endpoint takes. The July boundary (June -> previous season, July ->
 * new season) lives in getCurrentSeason(); this just takes its first
 * part.
 */
export function currentSeasonStartYear(now = new Date()): number {
  const parts = getCurrentSeason().split('/');
  const start = Number.parseInt(parts[0] ?? '', 10);
  if (Number.isFinite(start)) return start;
  return now.getUTCFullYear();
}

/** Calendar years a season spans ("2025/2026" -> [2025, 2026]). */
export function calendarYearsForSeason(season: string): number[] {
  const m = String(season || '').match(/^(\d{4})\/(\d{4})$/);
  if (!m) return [currentSeasonEndYear()];
  const start = Number.parseInt(m[1], 10);
  const end = Number.parseInt(m[2], 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [currentSeasonEndYear()];
  return start === end ? [start] : [start, end];
}

export function espnStandingsUrl(espnSlug: string, seasonYear: number): string {
  return `${ESPN_STANDINGS_BASE}/${encodeURIComponent(espnSlug)}/standings?season=${seasonYear}`;
}

export function espnScoreboardUrl(espnSlug: string, dates: string): string {
  return `${ESPN_SITE_BASE}/${encodeURIComponent(espnSlug)}/scoreboard?limit=${ESPN_SCOREBOARD_LIMIT}&dates=${encodeURIComponent(dates)}`;
}

/**
 * One ESPN GET. Throws EspnFetchError (never returns a non-JSON / error
 * body). 404 = ESPN does not serve this league (or season); 400 = the
 * request itself is wrong (e.g. a date range); 403 = Akamai blocked us;
 * anything else non-2xx / network / bad JSON is its own kind so the
 * caller can decide whether to mark the league unavailable or just retry.
 */
/**
 * Same path on the fallback host (site.api.espn.com), or null when the
 * URL is not on the primary web host. A 403 is a property of the host,
 * not the request, so only a 403 ever retries on the other host.
 */
export function espnFallbackUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'site.web.api.espn.com') return null;
  parsed.hostname = ESPN_SITE_FALLBACK_HOST;
  return parsed.toString();
}

async function fetchEspnJsonOnce(
  url: string,
  options: { timeoutMs?: number; fetchImpl?: EspnFetchImpl } = {}
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? ESPN_FETCH_TIMEOUT_MS;
  const doFetch: EspnFetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  // Race the timeout as well as signalling abort: a fetch implementation
  // that ignores the signal must still not hang the sync.
  let onTimeout: (err: Error) => void = () => {};
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    onTimeout = reject;
  });
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch {
      // Ignore — the timeout rejection below is what matters.
    }
    onTimeout(new EspnFetchError('network', `ESPN request timed out after ${timeoutMs}ms for ${url}`));
  }, timeoutMs);
  let res: Response;
  try {
    // Per-host pacing (hostRateLimiter): 1 req/s + jitter, concurrency 2,
    // full-jitter backoff, Retry-After honoured. maxAttempts: 3 (within
    // the research 3–5 range): ESPN is a secondary source and this call
    // is bounded by the 15 s timeout race — 3 attempts keep the worst
    // backoff (~3 s) inside it, so a persistent 500 still surfaces as
    // 'http' instead of timing out into 'network'. The 15 s timeout still
    // bounds the whole paced call — a retry that does not fit in it is
    // cut off by the timeout, as before. A HostDeferredError (Retry-After
    // > 600 s) propagates unwrapped so the sync service can defer the lane.
    res = await Promise.race([
      pacedFetch(
        url,
        {
          headers: {
            'User-Agent': ESPN_USER_AGENT,
            Accept: 'application/json, text/plain, */*',
          },
          signal: controller.signal,
        },
        { fetchImpl: doFetch, signal: controller.signal, maxAttempts: 3 }
      ),
      timeoutPromise,
    ]);
  } catch (err: any) {
    if (err instanceof EspnFetchError) throw err;
    if (err instanceof HostDeferredError) throw err;
    throw new EspnFetchError('network', `ESPN request failed: ${err?.message || err}`, undefined);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 404) throw new EspnFetchError('not_found', `ESPN 404 for ${url}`, 404);
  if (res.status === 400) throw new EspnFetchError('bad_request', `ESPN 400 for ${url}`, 400);
  if (res.status === 403) throw new EspnFetchError('blocked', `ESPN 403 (Akamai) for ${url}`, 403);
  if (!res.ok) throw new EspnFetchError('http', `ESPN HTTP ${res.status} for ${url}`, res.status);
  let text = '';
  try {
    text = await res.text();
  } catch (err: any) {
    throw new EspnFetchError('network', `ESPN body read failed: ${err?.message || err}`, res.status);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new EspnFetchError('invalid_json', `ESPN returned non-JSON for ${url}`, res.status);
  }
}

/**
 * Fetch one ESPN JSON document, with a one-shot host fallback: if the
 * primary web host answers 403 (Akamai), retry the same path once on
 * the site host. Any other error kind (404/400/500/network/bad JSON)
 * surfaces immediately — those are about the league or the request,
 * not the host. If the fallback host also 403s, its 'blocked' error
 * surfaces and the sync service treats it as a transient error (retry
 * next sync, never fail the sync).
 */
export async function fetchEspnJson(
  url: string,
  options: { timeoutMs?: number; fetchImpl?: EspnFetchImpl } = {}
): Promise<unknown> {
  try {
    return await fetchEspnJsonOnce(url, options);
  } catch (err) {
    if (!(err instanceof EspnFetchError) || err.kind !== 'blocked') throw err;
    const fallbackUrl = espnFallbackUrl(url);
    if (!fallbackUrl) throw err;
    return await fetchEspnJsonOnce(fallbackUrl, options);
  }
}

export async function fetchEspnStandingsRaw(
  espnSlug: string,
  seasonYear: number,
  fetchImpl?: EspnFetchImpl
): Promise<unknown> {
  return fetchEspnJson(espnStandingsUrl(espnSlug, seasonYear), { fetchImpl });
}

export async function fetchEspnScoreboardRaw(
  espnSlug: string,
  dates: string,
  fetchImpl?: EspnFetchImpl
): Promise<unknown> {
  return fetchEspnJson(espnScoreboardUrl(espnSlug, dates), { fetchImpl });
}

/** Best-known-name mapping for an ESPN team name. Score >= 800 (identical
 * compact / canonical / core name) is a confident same-club match; anything
 * weaker keeps the ESPN name verbatim so a near-miss never renames a club
 * into the wrong team. Exact lowercase match short-circuits. */
export function mapEspnTeamName(espnName: string, knownNames: string[] = []): string {
  const raw = String(espnName || '').trim();
  if (!raw) return raw;
  const lower = raw.toLowerCase();
  for (const known of knownNames) {
    if (String(known || '').trim().toLowerCase() === lower) return String(known).trim();
  }
  let bestName: string | null = null;
  let bestScore = 0;
  for (const known of knownNames) {
    const k = String(known || '').trim();
    if (!k) continue;
    const score = teamMatchScore(k, raw);
    if (score > bestScore) {
      bestScore = score;
      bestName = k;
    }
  }
  if (bestName && bestScore >= 800) return bestName;
  return raw;
}

function asRecord(v: unknown): Record<string, any> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, any>) : null;
}

function statValue(stats: unknown, names: string[]): number | undefined {
  if (!Array.isArray(stats)) return undefined;
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  for (const s of stats) {
    const r = asRecord(s);
    if (!r || typeof r.name !== 'string') continue;
    if (!wanted.has(r.name.toLowerCase())) continue;
    const v = Number(r.value);
    if (Number.isFinite(v)) return v;
  }
  return undefined;
}

export interface EspnStandingsParseResult {
  table: LeagueStandingTable | null;
  /** Why the payload produced no table (for logging, not an error). */
  skippedReason?: string;
  /** Pre-mapping ESPN team names (before known-name mapping) — used by
   * the sync service's league-mismatch guard. */
  espnTeamNames?: string[];
}

/**
 * Parse an ESPN standings payload into the app's LeagueStandingTable.
 * Accepts the children-nested form (grouped competitions) and the flat
 * `standings.entries` form. Returns null (never throws) when the payload
 * has no usable table — including a table where no team has played yet
 * (not-yet-started / substituted season).
 */
export function parseEspnStandings(
  raw: unknown,
  opts: { leagueCode: string; leagueName: string; country?: string; season: string; knownNames?: string[] }
): EspnStandingsParseResult {
  const root = asRecord(raw);
  if (!root) return { table: null, skippedReason: 'not_an_object' };
  let entries: unknown[] = [];
  let groupName: string | undefined;
  const children = Array.isArray(root.children) ? root.children : [];
  if (children.length > 0) {
    for (const child of children) {
      const c = asRecord(child);
      const st = c ? asRecord(c.standings) : null;
      const es = st && Array.isArray(st.entries) ? st.entries : [];
      if (es.length > 0) {
        entries = es;
        groupName = typeof c?.name === 'string' ? c.name : undefined;
        break;
      }
    }
    if (entries.length === 0) {
      // Grouped payload with no usable group (e.g. a cup with groups but
      // no table yet) — fall through to the flat form check below.
    }
  }
  if (entries.length === 0) {
    const st = asRecord(root.standings);
    if (st && Array.isArray(st.entries)) entries = st.entries;
  }
  if (entries.length === 0) return { table: null, skippedReason: 'no_entries' };

  const table: LeagueStandingEntry[] = [];
  const espnTeamNames: string[] = [];
  entries.forEach((entryRaw, idx) => {
    const entry = asRecord(entryRaw);
    if (!entry) return;
    const team = asRecord(entry.team);
    if (!team) return;
    const espnName =
      typeof team.displayName === 'string' && team.displayName.trim()
        ? team.displayName.trim()
        : typeof team.shortDisplayName === 'string' && team.shortDisplayName.trim()
          ? team.shortDisplayName.trim()
          : typeof team.abbreviation === 'string'
            ? team.abbreviation.trim()
            : '';
    if (!espnName) return;
    espnTeamNames.push(espnName);
    const teamName = mapEspnTeamName(espnName, opts.knownNames);
    const stats = entry.stats;
    const played = statValue(stats, ['gamesPlayed', 'games_played', 'played']) ?? 0;
    const won = statValue(stats, ['wins', 'won']) ?? 0;
    const drawn = statValue(stats, ['ties', 'draws', 'drawn']) ?? 0;
    const lost = statValue(stats, ['losses', 'lost']) ?? 0;
    const goalsFor = statValue(stats, ['pointsFor', 'points_for', 'goalsFor', 'goals_for', 'goals']) ?? 0;
    const goalsAgainst = statValue(stats, ['pointsAgainst', 'points_against', 'goalsAgainst', 'goals_against']) ?? 0;
    const goalDifference =
      statValue(stats, ['pointDifferential', 'point_differential', 'goalDifference', 'goal_difference']) ??
      goalsFor - goalsAgainst;
    const points = statValue(stats, ['points']) ?? won * 3 + drawn;
    const rank = statValue(stats, ['rank']) ?? idx + 1;
    table.push({
      rank,
      teamId: team.id !== undefined && team.id !== null ? String(team.id) : undefined,
      teamName,
      played,
      won,
      drawn,
      lost,
      goalsFor,
      goalsAgainst,
      goalDifference,
      points,
    });
  });

  if (table.length === 0) return { table: null, skippedReason: 'no_rows', espnTeamNames };
  if (!table.some((r) => r.played > 0)) return { table: null, skippedReason: 'no_played', espnTeamNames };
  table.sort((a, b) => a.rank - b.rank);
  return {
    espnTeamNames,
    table: {
      leagueCode: opts.leagueCode,
      leagueName: opts.leagueName,
      country: opts.country,
      season: opts.season,
      updatedAt: new Date().toISOString(),
      source: 'ESPN',
      table,
      groups: groupName ? [{ name: groupName, table }] : undefined,
    },
  };
}

export interface EspnScoreboardParseResult {
  matches: HistoricalMatch[];
  /** Finished events skipped (no usable scores / teams). */
  skipped: number;
  /** True when the response hit the limit exactly (year may be truncated). */
  hitLimit: boolean;
  /** Distinct pre-mapping ESPN team names (before known-name mapping) —
   * used by the sync service's league-mismatch guard. */
  espnTeamNames?: string[];
}

function parseEspnScore(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Parse an ESPN scoreboard payload (one day or one calendar year) into
 * finished HistoricalMatch rows. Only `status.type.state === 'post'` events
 * with both scores parsed become rows; scheduled / live / postponed events
 * are ignored. Never throws — malformed events are skipped and counted.
 */
export function parseEspnScoreboard(
  raw: unknown,
  opts: { leagueCode: string; leagueName: string; knownNames?: string[] }
): EspnScoreboardParseResult {
  const root = asRecord(raw);
  const events = root && Array.isArray(root.events) ? root.events : [];
  const matches: HistoricalMatch[] = [];
  const espnTeamNamesSet = new Set<string>();
  const seen = new Set<string>();
  let skipped = 0;
  for (const eventRaw of events) {
    const event = asRecord(eventRaw);
    if (!event) {
      skipped++;
      continue;
    }
    const competitions = Array.isArray(event.competitions) ? event.competitions : [];
    const comp = asRecord(competitions[0]);
    if (!comp) {
      skipped++;
      continue;
    }
    const status = asRecord(comp.status) ?? asRecord(event.status);
    const statusType = status ? asRecord(status.type) : null;
    const state = typeof statusType?.state === 'string' ? statusType.state : '';
    const completed = statusType?.completed === true;
    if (state !== 'post' && !completed) continue; // scheduled / live / postponed: not history
    const dateRaw = typeof comp.date === 'string' ? comp.date : typeof event.date === 'string' ? event.date : '';
    const dateStr = dateRaw.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      skipped++;
      continue;
    }
    const competitors = Array.isArray(comp.competitors) ? comp.competitors : [];
    const home = competitors.map((c) => asRecord(c)).find((c) => c?.homeAway === 'home');
    const away = competitors.map((c) => asRecord(c)).find((c) => c?.homeAway === 'away');
    if (!home || !away) {
      skipped++;
      continue;
    }
    const homeScore = parseEspnScore(home.score);
    const awayScore = parseEspnScore(away.score);
    if (homeScore === null || awayScore === null) {
      skipped++;
      continue;
    }
    const homeTeamRaw = asRecord(home.team);
    const awayTeamRaw = asRecord(away.team);
    const homeEspnName =
      typeof homeTeamRaw?.displayName === 'string' ? homeTeamRaw.displayName : typeof homeTeamRaw?.shortDisplayName === 'string' ? homeTeamRaw.shortDisplayName : '';
    const awayEspnName =
      typeof awayTeamRaw?.displayName === 'string' ? awayTeamRaw.displayName : typeof awayTeamRaw?.shortDisplayName === 'string' ? awayTeamRaw.shortDisplayName : '';
    if (!homeEspnName.trim() || !awayEspnName.trim()) {
      skipped++;
      continue;
    }
    espnTeamNamesSet.add(homeEspnName.trim());
    espnTeamNamesSet.add(awayEspnName.trim());
    const homeTeam = mapEspnTeamName(homeEspnName, opts.knownNames);
    const awayTeam = mapEspnTeamName(awayEspnName, opts.knownNames);
    const dedupeKey = `${dateStr}__${homeTeam.toLowerCase()}__${awayTeam.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const eventId = event.id !== undefined && event.id !== null ? String(event.id) : `${dateStr}-${homeTeam}-${awayTeam}`;
    matches.push({
      id: `espn_${eventId}`,
      div: opts.leagueCode,
      season: getSeasonForDateStr(dateStr),
      matchDate: dateStr,
      homeTeam,
      awayTeam,
      fthg: homeScore,
      ftag: awayScore,
      ftr: homeScore > awayScore ? 'H' : homeScore < awayScore ? 'A' : 'D',
      leagueName: opts.leagueName,
    });
  }
  return { matches, skipped, hitLimit: events.length >= ESPN_SCOREBOARD_LIMIT, espnTeamNames: Array.from(espnTeamNamesSet) };
}
