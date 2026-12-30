import { cleanStr } from '../core/leagueMapper.js';
import { normalizeDateStr } from '../core/dateUtils.js';
import { Fixture } from '../core/types.js';

/**
 * Melbet availability gate.
 *
 * The Full Data Sync discovers the upcoming universe from Flashscore first,
 * then checks every Flashscore fixture against the Melbet upcoming slate.
 * A match is "available on Melbet" when Melbet lists it — matched by
 * normalised team names + UTC kickoff date, reusing the exact `cleanStr`
 * keying the Melbet odds prefetch uses for its top-listing fast path
 * (`topGameByTeams` in melbetOddsService). No new matcher, no extra
 * requests: both slates are already fetched in Stage 2, so this is a pure
 * in-memory join over them.
 *
 * This module is deliberately dependency-free (no DB import) so the matcher
 * stays unit-testable without opening SQLite.
 */

export const MELBET_AVAILABILITY_SETTING_KEY = 'melbet_availability_v1';
/** A persisted availability snapshot older than this is treated as unknown. */
export const MELBET_AVAILABILITY_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Why a Flashscore fixture had no Melbet match — recorded per fixture so
 * the matcher's false-negative rate can be measured instead of guessed:
 * - `date_mismatch`: same teams listed, different kickoff date.
 * - `name_variant`: a match on the same date shares one team (the other
 *   side is named differently in the two feeds).
 * - `not_listed`: no Melbet fixture plausibly matches at all.
 */
export type MelbetMissReason = 'name_variant' | 'date_mismatch' | 'not_listed';

export interface MelbetAvailabilitySnapshot {
  checkedAt: string;
  melbetHealthy: boolean;
  /** True when the Melbet check itself failed and the run fell back to scraping all matches. */
  fallbackUsed: boolean;
  flashscoreUpcomingCount: number;
  melbetAvailableCount: number;
  melbetNotAvailableCount: number;
  /** Melbet fixture ids (`mb_*`) that matched a Flashscore fixture. */
  availableIds: string[];
  /** Flashscore fixture ids (`fs_*`) with no Melbet match. */
  notAvailableIds: string[];
  /** Team+date keys of the not-available fixtures, so a stale `mb_*` row for
   * the same match (a match that dropped off Melbet) is recognised too. */
  notAvailableKeys: string[];
  /** Miss reason per not-available fixture id (see MelbetMissReason). */
  missReasons?: Record<string, MelbetMissReason>;
}

export interface MelbetAvailabilityResult {
  /** Melbet fixtures that matched a Flashscore fixture — the scrape set. */
  availableMelbet: Fixture[];
  /** Flashscore fixtures that matched a Melbet fixture. */
  availableFlashscore: Fixture[];
  /** Flashscore fixtures with no Melbet match — listed, not scraped. */
  notAvailable: Fixture[];
  /** Miss reason per not-available Flashscore fixture id. */
  missReasons: Record<string, MelbetMissReason>;
  melbetHealthy: boolean;
  fallbackUsed: boolean;
}

/**
 * Team+date key shared by both sides of the join. The date is the UTC
 * kickoff date, so the same two teams meeting twice in a week (league +
 * cup, two legs) never collide.
 */
export function buildMelbetTeamDateKey(
  homeTeam?: string,
  awayTeam?: string,
  matchDate?: string
): string | null {
  const home = cleanStr(homeTeam || '');
  const away = cleanStr(awayTeam || '');
  const rawDate = String(matchDate || '').trim();
  if (!home || !away || !rawDate) return null;
  const date = normalizeDateStr(rawDate);
  return `${date}::${home}::${away}`;
}

const CLUB_SUFFIX_TOKENS = new Set([
  'fc', 'cf', 'ac', 'sc', 'afc', 'as', 'ssc', 'fk', 'sk', 'nk', 'cs', 'rc', 'bc', 'ifk', 'bk', 'sv', 'fv', 'tsv',
]);

/** Unambiguous abbreviations mapped to their canonical club. Kept small on
 * purpose: a wrong alias would match the wrong match. */
const TEAM_ALIASES: Record<string, string> = {
  man_utd: 'manchester_united',
  man_united: 'manchester_united',
  man_city: 'manchester_city',
  spurs: 'tottenham_hotspur',
  tottenham: 'tottenham_hotspur',
  psg: 'paris_saint_germain',
  paris_sg: 'paris_saint_germain',
};

/**
 * Fix 4 (coverage 745/1495) — alias-normalised team key: cleanStr, then
 * strip leading/trailing club tokens ("Real Madrid CF" -> "real_madrid")
 * and map well-known abbreviations to their canonical club. This is the
 * second-pass key: the exact `cleanStr` key stays the core matcher, and
 * this key only rescues fixtures the exact key missed.
 */
export function normalizeTeamAliasKey(name?: string): string {
  const base = cleanStr(name || '');
  if (!base) return '';
  let tokens = base.split('_').filter(Boolean);
  while (tokens.length > 1 && CLUB_SUFFIX_TOKENS.has(tokens[0])) tokens = tokens.slice(1);
  while (tokens.length > 1 && CLUB_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) tokens = tokens.slice(0, -1);
  const joined = tokens.join('_');
  return TEAM_ALIASES[joined] || joined;
}

/** Second-pass team+date key using alias-normalised team names. */
export function buildMelbetCoreTeamDateKey(
  homeTeam?: string,
  awayTeam?: string,
  matchDate?: string
): string | null {
  const home = normalizeTeamAliasKey(homeTeam);
  const away = normalizeTeamAliasKey(awayTeam);
  const rawDate = String(matchDate || '').trim();
  if (!home || !away || !rawDate) return null;
  return `${normalizeDateStr(rawDate)}::${home}::${away}`;
}

function shiftUtcDate(dateStr: string, days: number): string | null {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Join Flashscore upcoming fixtures against the Melbet upcoming slate.
 * When Melbet itself is unhealthy (`melbetHealthy === false`) the check
 * cannot be trusted, so every fixture is treated as available (fallback to
 * the previous behaviour: scrape all) and `fallbackUsed` is set — a Melbet
 * outage must never silently empty the app.
 *
 * Matching passes, in order (first match wins):
 *  1. Exact normalised team names + same UTC kickoff date (the core).
 *  2. Alias-normalised team names (club suffixes stripped, well-known
 *     abbreviations mapped) + same UTC kickoff date.
 *  3. Exact team names + kickoff date ±1 day (UTC-date boundary: a match
 *     at 00:30 local time can sit on different UTC dates in the two feeds).
 *  4. Alias-normalised team names + kickoff date ±1 day.
 * Passes 2–4 only rescue fixtures pass 1 missed; they never override an
 * exact match, and a fixture still unmatched after all four passes gets a
 * recorded miss reason (`missReasons`) so false negatives can be measured.
 */
export function matchFixturesToMelbet(
  flashscoreFixtures: Fixture[],
  melbetFixtures: Fixture[],
  options?: { melbetHealthy?: boolean }
): MelbetAvailabilityResult {
  const melbetHealthy = options?.melbetHealthy ?? true;
  if (!melbetHealthy) {
    return {
      availableMelbet: melbetFixtures,
      availableFlashscore: flashscoreFixtures,
      notAvailable: [],
      missReasons: {},
      melbetHealthy: false,
      fallbackUsed: true,
    };
  }

  const melbetByTeamDate = new Map<string, Fixture>();
  const melbetByCoreTeamDate = new Map<string, Fixture>();
  const melbetByTeams = new Map<string, Fixture>();
  const melbetTeamsByDate = new Map<string, Set<string>>();
  const melbetIds = new Set<string>();
  for (const m of melbetFixtures) {
    if (!m) continue;
    if (m.id) melbetIds.add(m.id);
    const key = buildMelbetTeamDateKey(m.homeTeam, m.awayTeam, m.matchDate);
    if (key && !melbetByTeamDate.has(key)) {
      melbetByTeamDate.set(key, m);
    }
    const coreKey = buildMelbetCoreTeamDateKey(m.homeTeam, m.awayTeam, m.matchDate);
    if (coreKey && !melbetByCoreTeamDate.has(coreKey)) {
      melbetByCoreTeamDate.set(coreKey, m);
    }
    const home = cleanStr(m.homeTeam || '');
    const away = cleanStr(m.awayTeam || '');
    const date = normalizeDateStr(String(m.matchDate || '').trim());
    if (home && away) {
      const teamsKey = `${home}::${away}`;
      if (!melbetByTeams.has(teamsKey)) melbetByTeams.set(teamsKey, m);
    }
    if (date) {
      let set = melbetTeamsByDate.get(date);
      if (!set) {
        set = new Set<string>();
        melbetTeamsByDate.set(date, set);
      }
      if (home) set.add(home);
      if (away) set.add(away);
      const coreHome = normalizeTeamAliasKey(m.homeTeam);
      const coreAway = normalizeTeamAliasKey(m.awayTeam);
      if (coreHome) set.add(coreHome);
      if (coreAway) set.add(coreAway);
    }
  }

  const availableMelbet: Fixture[] = [];
  const availableFlashscore: Fixture[] = [];
  const notAvailable: Fixture[] = [];
  const missReasons: Record<string, MelbetMissReason> = {};
  const seenMelbetIds = new Set<string>();

  const claimMatch = (f: Fixture, matched: Fixture): void => {
    if (matched.id && !seenMelbetIds.has(matched.id)) {
      seenMelbetIds.add(matched.id);
      availableMelbet.push(matched);
    }
    availableFlashscore.push(f);
  };

  for (const f of flashscoreFixtures) {
    if (!f) continue;
    // A fixture that already is a Melbet fixture (mb_* id) is available by definition.
    if (typeof f.id === 'string' && f.id.startsWith('mb_')) {
      if (!seenMelbetIds.has(f.id)) {
        seenMelbetIds.add(f.id);
        availableMelbet.push(f);
      }
      availableFlashscore.push(f);
      continue;
    }
    const date = normalizeDateStr(String(f.matchDate || '').trim());
    const home = cleanStr(f.homeTeam || '');
    const away = cleanStr(f.awayTeam || '');
    const coreHome = normalizeTeamAliasKey(f.homeTeam);
    const coreAway = normalizeTeamAliasKey(f.awayTeam);

    // Pass 1: exact teams + same UTC date.
    let matched = buildMelbetTeamDateKey(f.homeTeam, f.awayTeam, f.matchDate)
      ? melbetByTeamDate.get(buildMelbetTeamDateKey(f.homeTeam, f.awayTeam, f.matchDate)!)
      : undefined;
    // Pass 2: alias-normalised teams + same UTC date.
    if (!matched) {
      const coreKey = buildMelbetCoreTeamDateKey(f.homeTeam, f.awayTeam, f.matchDate);
      matched = coreKey ? melbetByCoreTeamDate.get(coreKey) : undefined;
    }
    // Pass 3/4: same teams, kickoff date ±1 day (UTC-date boundary).
    if (!matched && date && home && away) {
      for (const shift of [-1, 1]) {
        const shifted = shiftUtcDate(date, shift);
        if (!shifted) continue;
        const byDate =
          melbetByTeamDate.get(`${shifted}::${home}::${away}`) ||
          melbetByCoreTeamDate.get(`${shifted}::${coreHome}::${coreAway}`);
        if (byDate) {
          matched = byDate;
          break;
        }
      }
    }
    if (matched) {
      claimMatch(f, matched);
      continue;
    }

    notAvailable.push(f);
    // Miss reason: same teams listed on another date -> date_mismatch;
    // a match on the same date sharing one team -> name_variant;
    // otherwise the match is genuinely not listed.
    if (f.id) {
      let reason: MelbetMissReason = 'not_listed';
      if (home && away && melbetByTeams.has(`${home}::${away}`)) {
        reason = 'date_mismatch';
      } else if (date && (coreHome || coreAway)) {
        const teamsOnDate = melbetTeamsByDate.get(date);
        if (teamsOnDate && (teamsOnDate.has(coreHome) || teamsOnDate.has(coreAway))) {
          reason = 'name_variant';
        }
      }
      missReasons[f.id] = reason;
    }
  }

  return {
    availableMelbet,
    availableFlashscore,
    notAvailable,
    missReasons,
    melbetHealthy: true,
    fallbackUsed: false,
  };
}

export function buildMelbetAvailabilitySnapshot(
  result: MelbetAvailabilityResult,
  flashscoreUpcomingCount: number
): MelbetAvailabilitySnapshot {
  return {
    checkedAt: new Date().toISOString(),
    melbetHealthy: result.melbetHealthy,
    fallbackUsed: result.fallbackUsed,
    flashscoreUpcomingCount,
    melbetAvailableCount: result.availableFlashscore.length,
    melbetNotAvailableCount: result.notAvailable.length,
    availableIds: result.availableMelbet.map((f) => f.id).filter(Boolean),
    notAvailableIds: result.notAvailable.map((f) => f.id).filter(Boolean),
    notAvailableKeys: result.notAvailable
      .map((f) => buildMelbetTeamDateKey(f.homeTeam, f.awayTeam, f.matchDate))
      .filter((k): k is string => Boolean(k)),
    missReasons: result.missReasons,
  };
}

export function isMelbetAvailabilitySnapshotFresh(
  snapshot: MelbetAvailabilitySnapshot | null | undefined,
  maxAgeMs: number = MELBET_AVAILABILITY_SNAPSHOT_MAX_AGE_MS
): boolean {
  if (!snapshot || !snapshot.checkedAt) return false;
  const at = Date.parse(snapshot.checkedAt);
  if (!Number.isFinite(at)) return false;
  return Date.now() - at <= maxAgeMs;
}

/**
 * True when a fresh snapshot says this fixture is not on Melbet. Matches by
 * fixture id (the `fs_*` row) or by team+date key (a stale `mb_*` row for
 * the same match). Fixtures the snapshot never saw (listed after it was
 * taken) are NOT gated out — unknown means available.
 */
export function isFixtureGatedOutBySnapshot(
  fixture: Fixture,
  snapshot: MelbetAvailabilitySnapshot | null | undefined
): boolean {
  if (!snapshot || snapshot.fallbackUsed) return false;
  if (fixture.id && snapshot.notAvailableIds.includes(fixture.id)) return true;
  const key = buildMelbetTeamDateKey(fixture.homeTeam, fixture.awayTeam, fixture.matchDate);
  return Boolean(key && snapshot.notAvailableKeys.includes(key));
}

/**
 * Filter a fixture list by a persisted availability snapshot. Returns the
 * input unchanged when there is no snapshot, it is stale, or it was
 * recorded with the Melbet-outage fallback (unknown/outage means available).
 */
export function filterFixturesByMelbetAvailabilitySnapshot(
  fixtures: Fixture[],
  snapshot: MelbetAvailabilitySnapshot | null | undefined,
  maxAgeMs: number = MELBET_AVAILABILITY_SNAPSHOT_MAX_AGE_MS
): Fixture[] {
  if (!snapshot || !isMelbetAvailabilitySnapshotFresh(snapshot, maxAgeMs)) {
    return fixtures;
  }
  return fixtures.filter((f) => !isFixtureGatedOutBySnapshot(f, snapshot));
}
