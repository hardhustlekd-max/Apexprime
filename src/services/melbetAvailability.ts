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
}

export interface MelbetAvailabilityResult {
  /** Melbet fixtures that matched a Flashscore fixture — the scrape set. */
  availableMelbet: Fixture[];
  /** Flashscore fixtures that matched a Melbet fixture. */
  availableFlashscore: Fixture[];
  /** Flashscore fixtures with no Melbet match — listed, not scraped. */
  notAvailable: Fixture[];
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

/**
 * Join Flashscore upcoming fixtures against the Melbet upcoming slate.
 * When Melbet itself is unhealthy (`melbetHealthy === false`) the check
 * cannot be trusted, so every fixture is treated as available (fallback to
 * the previous behaviour: scrape all) and `fallbackUsed` is set — a Melbet
 * outage must never silently empty the app.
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
      melbetHealthy: false,
      fallbackUsed: true,
    };
  }

  const melbetByTeamDate = new Map<string, Fixture>();
  const melbetIds = new Set<string>();
  for (const m of melbetFixtures) {
    if (!m) continue;
    if (m.id) melbetIds.add(m.id);
    const key = buildMelbetTeamDateKey(m.homeTeam, m.awayTeam, m.matchDate);
    if (key && !melbetByTeamDate.has(key)) {
      melbetByTeamDate.set(key, m);
    }
  }

  const availableMelbet: Fixture[] = [];
  const availableFlashscore: Fixture[] = [];
  const notAvailable: Fixture[] = [];
  const seenMelbetIds = new Set<string>();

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
    const key = buildMelbetTeamDateKey(f.homeTeam, f.awayTeam, f.matchDate);
    const matched = key ? melbetByTeamDate.get(key) : undefined;
    if (matched) {
      if (!seenMelbetIds.has(matched.id)) {
        seenMelbetIds.add(matched.id);
        availableMelbet.push(matched);
      }
      availableFlashscore.push(f);
    } else {
      notAvailable.push(f);
    }
  }

  return {
    availableMelbet,
    availableFlashscore,
    notAvailable,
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
