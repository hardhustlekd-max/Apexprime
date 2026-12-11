import { Fixture, TeamFormMatch, TeamFormTrendSummary } from './types.js';
import { normalizeDateStr } from './dateUtils.js';

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function matchResultToSparkPoint(result: 'W' | 'D' | 'L', goalsFor?: number, goalsAgainst?: number): number {
  const hasGoals =
    typeof goalsFor === 'number' &&
    Number.isFinite(goalsFor) &&
    typeof goalsAgainst === 'number' &&
    Number.isFinite(goalsAgainst);
  const gd = hasGoals ? clamp(goalsFor - goalsAgainst, -3, 3) : 0;

  if (result === 'W') {
    return hasGoals ? Math.round(80 + Math.max(1, gd) * 6) : 90;
  }
  if (result === 'D') {
    return 45;
  }
  return hasGoals ? Math.round(18 + Math.min(-1, gd) * 4) : 12;
}

/**
 * Computes a compact 5-match chronological form sparkline & trend direction
 * from either detailed TeamFormMatch records or a newest-first W/D/L sequence.
 */
export function computeTeamFormTrend(
  recentMatches?: TeamFormMatch[],
  recentForm?: ('W' | 'D' | 'L')[]
): TeamFormTrendSummary | undefined {
  let results: ('W' | 'D' | 'L')[] = [];
  let points: number[] = [];

  if (Array.isArray(recentMatches) && recentMatches.length > 0) {
    const valid = recentMatches
      .map((m, idx) => ({ m, idx }))
      .filter(({ m }) => m && (m.result === 'W' || m.result === 'D' || m.result === 'L'));

    if (valid.length > 0) {
      // Sort newest-first (preserving original order for identical/missing dates), take last 5, then reverse to oldest -> newest
      valid.sort((a, b) => {
        const da = normalizeDateStr(a.m.date || '');
        const db = normalizeDateStr(b.m.date || '');
        if (da !== db) return db.localeCompare(da);
        return a.idx - b.idx;
      });

      const chronological = valid.slice(0, 5).reverse().map((entry) => entry.m);
      results = chronological.map((m) => m.result);
      points = chronological.map((m) => matchResultToSparkPoint(m.result, m.goalsFor, m.goalsAgainst));
    }
  }

  if (results.length === 0 && Array.isArray(recentForm) && recentForm.length > 0) {
    // TeamStatsSummary.recentForm is stored newest-first -> slice 5 and reverse to oldest -> newest
    const validForm = recentForm
      .slice(0, 5)
      .filter((r): r is 'W' | 'D' | 'L' => r === 'W' || r === 'D' || r === 'L')
      .reverse();

    if (validForm.length > 0) {
      results = validForm;
      points = validForm.map((r) => matchResultToSparkPoint(r));
    }
  }

  if (results.length < 2) {
    return undefined;
  }

  const rawPoints = results.map((r) => (r === 'W' ? 3 : r === 'D' ? 1 : 0));
  const n = rawPoints.length;
  const xMean = (n - 1) / 2;
  const yMean = rawPoints.reduce((acc, v) => acc + v, 0) / n;

  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - xMean;
    numerator += dx * (rawPoints[i] - yMean);
    denominator += dx * dx;
  }

  const slope = denominator > 0 ? Number((numerator / denominator).toFixed(2)) : 0;

  let direction: TeamFormTrendSummary['direction'] = 'FLAT';
  let label: TeamFormTrendSummary['label'] = 'Steady';

  if (slope >= 0.3) {
    direction = 'UP';
    label = 'Improving';
  } else if (slope <= -0.3) {
    direction = 'DOWN';
    label = 'Declining';
  }

  return {
    results,
    points,
    direction,
    slope,
    label,
  };
}

/**
 * Resolves precomputed formTrend from slim list payloads or falls back to
 * computing from detailed stats/measurements when available on the fixture object.
 */
export function resolveFixtureFormTrend(
  fixture: Fixture
): { home?: TeamFormTrendSummary; away?: TeamFormTrendSummary } | undefined {
  if (fixture.formTrend && (fixture.formTrend.home || fixture.formTrend.away)) {
    return fixture.formTrend;
  }

  const h2hMeas = fixture.measurements?.h2h || fixture.prediction?.measurements?.h2h;
  const home = computeTeamFormTrend(
    fixture.homeStats?.recentMatches || h2hMeas?.homeRecentMatches,
    fixture.homeStats?.recentForm
  );
  const away = computeTeamFormTrend(
    fixture.awayStats?.recentMatches || h2hMeas?.awayRecentMatches,
    fixture.awayStats?.recentForm
  );

  if (!home && !away) {
    return undefined;
  }

  return {
    ...(home ? { home } : {}),
    ...(away ? { away } : {}),
  };
}
