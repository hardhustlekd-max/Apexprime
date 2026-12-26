import {
  HistoricalMatch,
  LeagueRuleProfile,
  LeagueRuleTier,
  LeagueStandingTable,
  ScrapedMarketOdds,
  SyncJobStepRecord,
} from './types.js';
import { foldLatinAccents } from './feedParser.js';
import { resolveDisplayCompetitionName } from './leagueMapper.js';
import { safeJsonParse } from './safeJson.js';

export function parseMelbetOdds(raw: any): ScrapedMarketOdds | undefined {
  const parsed = typeof raw === 'string' ? safeJsonParse<ScrapedMarketOdds | null>(raw, null) : raw;
  if (parsed && parsed.provider === 'MELBET') {
    if (parsed.marketOddsByKey && typeof parsed.marketOddsByKey === 'object') {
      const cleaned: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed.marketOddsByKey)) {
        const up = String(k || '').trim().toUpperCase();
        if (
          up === 'GOALS_ODD' ||
          up === 'GOALS_EVEN' ||
          up === 'ODD_EVEN' ||
          /(?:^|_)05(?:_|$)/.test(up)
        ) {
          continue;
        }
        if (typeof v === 'number' && Number.isFinite(v)) {
          cleaned[k] = v;
        }
      }
      parsed.marketOddsByKey = cleaned as ScrapedMarketOdds['marketOddsByKey'];
    }
    return parsed;
  }
  return undefined;
}

export function mapHistoricalMatchRow(r: any): HistoricalMatch {
  const divStr = String(r.div || '');
  return {
    id: String(r.id),
    div: divStr,
    leagueName: resolveDisplayCompetitionName(divStr),
    season: String(r.season),
    matchDate: String(r.match_date),
    homeTeam: String(r.home_team),
    awayTeam: String(r.away_team),
    fthg: Number(r.fthg),
    ftag: Number(r.ftag),
    ftr: (r.ftr as 'H' | 'D' | 'A') || 'D',
    hthg: r.hthg !== null && r.hthg !== undefined ? Number(r.hthg) : undefined,
    htag: r.htag !== null && r.htag !== undefined ? Number(r.htag) : undefined,
    hs: r.hs !== null && r.hs !== undefined ? Number(r.hs) : undefined,
    asShots: r.as_shots !== null && r.as_shots !== undefined ? Number(r.as_shots) : undefined,
    hst: r.hst !== null && r.hst !== undefined ? Number(r.hst) : undefined,
    ast: r.ast !== null && r.ast !== undefined ? Number(r.ast) : undefined,
  };
}

const GENERIC_TEAM_TOKENS = new Set([
  'fc', 'cf', 'sc', 'ac', 'fk', 'sk', 'sv', 'vfb', 'afc', 'cfc',
  'united', 'utd', 'city', 'town', 'rovers', 'athletic', 'real', 'club',
  'sporting', 'deportivo', 'atletico', 'women', 'woman', 'youth', 'reserves',
  'saint', 'inter', 'dynamo', 'olympic', 'olympique', 'national',
]);

export function extractTeamQueryTokens(teamName?: string): string[] {
  if (!teamName) return [];
  const folded = foldLatinAccents(teamName)
    .toLowerCase()
    .replace(/\(\s*(?:w|f|fem|femenino|femenina|frauen|vrouwen|ladies|women|u\d{2}|b|c|ii|iii|iv|2|3|res|reserves|youth|juv|juvenil|jong)\s*\)/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return [];
  const allTokens = folded.split(' ').filter((t) => t.length >= 3);
  const distinctive = allTokens.filter((t) => t.length >= 4 && !GENERIC_TEAM_TOKENS.has(t));
  const selected = distinctive.length > 0 ? distinctive : allTokens;
  return Array.from(new Set(selected)).sort((a, b) => b.length - a.length).slice(0, 3);
}

export function mapScrapedMatchRow(row: any, includeJsonBlobs = true): any {
  return {
    matchId: row.match_id,
    stage: row.stage,
    status: row.status,
    date: row.match_date,
    country: row.country,
    leagueName: row.league_name,
    home: { name: row.home_name, image: row.home_image },
    away: { name: row.away_name, image: row.away_image },
    result: {
      home: row.home_score,
      away: row.away_score,
      regulationTime: row.regulation_time,
      penalties: row.penalties,
    },
    information: includeJsonBlobs && row.information_json ? safeJsonParse(row.information_json, []) : [],
    statistics: includeJsonBlobs && row.statistics_json ? safeJsonParse(row.statistics_json, []) : [],
    scraped_at: row.scraped_at,
  };
}

export function mapLeagueStandingsRow(row: any): LeagueStandingTable & { standings?: any[] } {
  const parsedTable = safeJsonParse<any[]>(row.standings_json, []);
  const parsedGroups = row.groups_json ? safeJsonParse<any[]>(row.groups_json, []) : [];
  const groups =
    Array.isArray(parsedGroups) && parsedGroups.length > 0
      ? parsedGroups
      : Array.isArray(parsedTable) && parsedTable.length > 0
      ? [{ name: 'Standings', table: parsedTable }]
      : [];

  return {
    leagueCode: String(row.league_code),
    leagueName: String(row.league_name || row.league_code),
    country: row.country ? String(row.country) : undefined,
    leagueUrl: row.league_url ? String(row.league_url) : undefined,
    season: row.season ? String(row.season) : undefined,
    table: parsedTable,
    standings: parsedTable,
    groups,
    source: (row.source as any) || 'FLASHSCORE_SCRAPED',
    updatedAt: String(row.updated_at || ''),
  };
}

export function mapLeagueRuleRow(r: any): LeagueRuleProfile {
  return {
    league_id: String(r.league_id),
    league_name: String(r.league_name),
    tier: String(r.tier) as LeagueRuleTier,
    tier_label: String(r.tier_label || r.tier),
    source: r.source === 'EMPIRICAL_BLENDED' ? 'EMPIRICAL_BLENDED' : 'TIER_PRIOR',
    sample_size: Number(r.sample_size ?? 0),
    settled_predictions_count: Number(r.settled_predictions_count ?? 0),
    goal_scale: Number(r.goal_scale ?? 1.0),
    home_adv_scale: Number(r.home_adv_scale ?? 1.0),
    avg_goals_per_match: Number(r.avg_goals_per_match ?? 2.55),
    empirical_draw_rate: Number(r.empirical_draw_rate ?? 0.26),
    empirical_home_win_rate: Number(r.empirical_home_win_rate ?? 0.44),
    one_x2_penalty: Number(r.one_x2_penalty ?? 0.04),
    safe_market_boost: Number(r.safe_market_boost ?? 0.03),
    min_team_depth: Number(r.min_team_depth ?? 3),
    min_actionable_prob: Number(r.min_actionable_prob ?? 0.65),
    straight_1x2_min_prob: Number(r.straight_1x2_min_prob ?? 0.62),
    over_under_hit_rate: r.over_under_hit_rate !== null && r.over_under_hit_rate !== undefined ? Number(r.over_under_hit_rate) : undefined,
    over_under_goal_bias: r.over_under_goal_bias !== null && r.over_under_goal_bias !== undefined ? Number(r.over_under_goal_bias) : 0,
    over_under_penalty: r.over_under_penalty !== null && r.over_under_penalty !== undefined ? Number(r.over_under_penalty) : 0.01,
    over_under_min_prob: r.over_under_min_prob !== null && r.over_under_min_prob !== undefined ? Number(r.over_under_min_prob) : 0.62,
    historical_hit_rate: r.historical_hit_rate !== null && r.historical_hit_rate !== undefined ? Number(r.historical_hit_rate) : undefined,
    dixon_coles_rho: Number(r.dixon_coles_rho ?? -0.065),
    volatility_coefficient: Number(r.volatility_coefficient ?? 1.0),
    rule_notes: safeJsonParse<string[]>(r.rule_notes_json, []),
    updated_at: r.updated_at ? String(r.updated_at) : undefined,
  };
}

export function mapSyncJobRow(r: any): {
  id: string;
  jobType: 'FULL' | 'PREDICTIONS';
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  progress: number;
  currentStep: string;
  stepIndex: number;
  totalSteps: number;
  matchesCount: number;
  skippedCount: number;
  upcomingCount: number;
  predictionsCount: number;
  historicalPredictionsCount: number;
  livePredictionsCount: number;
  message?: string;
  error?: string;
  options?: Record<string, any>;
  stats?: any;
  steps?: SyncJobStepRecord[];
  startTime: number;
  lastUpdatedAt: number;
  endTime?: number;
  timedOut?: boolean;
} {
  return {
    id: String(r.id),
    jobType: (r.job_type === 'PREDICTIONS' ? 'PREDICTIONS' : 'FULL') as 'FULL' | 'PREDICTIONS',
    status: r.status as 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED',
    progress: Number(r.progress || 0),
    currentStep: String(r.current_step || ''),
    stepIndex: Number(r.step_index || 1),
    totalSteps: Number(r.total_steps || 1),
    matchesCount: Number(r.matches_count || 0),
    skippedCount: Number(r.skipped_count || 0),
    upcomingCount: Number(r.upcoming_count || 0),
    predictionsCount: Number(r.predictions_count || 0),
    historicalPredictionsCount: Number(r.historical_predictions_count || 0),
    livePredictionsCount: Number(r.live_predictions_count || 0),
    message: r.message ? String(r.message) : undefined,
    error: r.error ? String(r.error) : undefined,
    options: r.options_json ? safeJsonParse<Record<string, any> | undefined>(r.options_json, undefined) : undefined,
    stats: r.stats_json ? safeJsonParse<any>(r.stats_json, undefined) : undefined,
    steps: r.steps_json ? safeJsonParse<SyncJobStepRecord[] | undefined>(r.steps_json, undefined) : undefined,
    startTime: Number(r.start_time || 0),
    lastUpdatedAt: Number(r.last_updated_at || 0),
    endTime: r.end_time !== null && r.end_time !== undefined ? Number(r.end_time) : undefined,
    timedOut: Boolean(r.timed_out),
  };
}
