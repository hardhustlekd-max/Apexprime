import { sqliteDb, isSqliteEnabled, notifyDbMutation } from './sqliteClient.js';
import { cleanStr, isSimulationLeague } from './leagueMapper.js';
import { isFavoriteLeagueMatch } from './favoriteLeagues.js';
import {
  extractMostLosingRefs,
  extractTopWinningRefs,
  MostLosingLeagueRef,
  rankTopWinningLeagues,
  TopWinningLeagueInput,
  TopWinningLeagueRef,
  TopWinningLeagueStat,
} from './topWinningLeagues.js';
import {
  LeaguePerformanceCategory,
  PersistedLeaguePerformanceRecord,
} from './types.js';

export interface LeagueAccuracyAggregateInput {
  league: string;
  leagueName: string;
  settled: number;
  won: number;
  lost: number;
  void: number;
  accuracy: number;
}

export function parseCountryAndLeagueName(rawName: string): { name: string; country?: string } {
  const trimmed = String(rawName || '').trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const suffix = trimmed.slice(colonIdx + 1).trim();
    if (suffix) {
      return {
        country: prefix.replace(/\b\w/g, (c) => c.toUpperCase()),
        name: suffix,
      };
    }
  }
  return { name: trimmed };
}

function buildLeagueRankingKey(code: string, name: string, country?: string): string {
  const cleanCode = cleanStr(code || '');
  const cleanCountry = cleanStr(country || '');
  const cleanName = cleanStr(name || '');
  if (cleanCode && cleanCode !== cleanName) {
    return `${cleanCode}${cleanCountry ? `::${cleanCountry}` : ''}`;
  }
  if (cleanCountry && cleanName) {
    return `${cleanCountry}::${cleanName}`;
  }
  return cleanCode || cleanName || `league_${Math.random().toString(36).slice(2, 8)}`;
}

export function consolidateAndRankLeagueAccuracies(
  uniqueRecords: LeagueAccuracyAggregateInput[],
  maxTopCount = 15
): Array<TopWinningLeagueInput & TopWinningLeagueStat> {
  if (!uniqueRecords || uniqueRecords.length === 0) return [];

  const consolidated: TopWinningLeagueInput[] = [];
  for (const rec of uniqueRecords) {
    const rawName = String(rec.leagueName || rec.league || 'Unknown League').trim();
    const parsed = parseCountryAndLeagueName(rawName);
    const code = String(rec.league || parsed.name || '').trim();
    const name = parsed.name || code || 'Unknown League';

    if (isSimulationLeague(code, name, parsed.country)) {
      continue;
    }

    const existing = consolidated.find((item) =>
      isFavoriteLeagueMatch(
        { code: item.code || item.name, name: item.name, country: item.country },
        code,
        name,
        parsed.country
      )
    );

    if (existing) {
      existing.won += rec.won;
      existing.lost += rec.lost;
      existing.voidCount = (existing.voidCount || 0) + (rec.void || 0);
      if ((!existing.country || existing.country === 'Global') && parsed.country) {
        existing.country = parsed.country;
      }
      if ((!existing.code || existing.code === existing.name) && code && code !== name) {
        existing.code = code;
      }
    } else {
      consolidated.push({
        code: code || name,
        name,
        country: parsed.country,
        won: rec.won,
        lost: rec.lost,
        voidCount: rec.void || 0,
      });
    }
  }

  return rankTopWinningLeagues(consolidated, maxTopCount);
}

export function savePersistedLeagueRankings(
  ranked: Array<TopWinningLeagueInput & TopWinningLeagueStat>
): PersistedLeaguePerformanceRecord[] {
  if (!isSqliteEnabled()) return [];

  const now = new Date().toISOString();
  const persisted: PersistedLeaguePerformanceRecord[] = [];
  const usedKeys = new Set<string>();

  try {
    const insertStmt = sqliteDb.prepare(`
      INSERT INTO league_performance_rankings (
        league_key, league_code, league_name, country,
        won, lost, void_count, settled,
        win_rate, loss_rate, wilson_score, loss_wilson_score,
        category, is_top_winning, top_winning_rank,
        is_most_losing, most_losing_rank, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const writeTx = sqliteDb.transaction(() => {
      sqliteDb.exec('DELETE FROM league_performance_rankings;');

      for (const entry of ranked) {
        if (isSimulationLeague(entry.code, entry.name, entry.country)) {
          continue;
        }
        const code = String(entry.code || entry.name || '').trim();
        const name = String(entry.name || entry.code || 'Unknown League').trim();
        let leagueKey = buildLeagueRankingKey(code, name, entry.country);
        if (usedKeys.has(leagueKey)) {
          let suffix = 2;
          while (usedKeys.has(`${leagueKey}_${suffix}`)) {
            suffix++;
          }
          leagueKey = `${leagueKey}_${suffix}`;
        }
        usedKeys.add(leagueKey);

        const category: LeaguePerformanceCategory = entry.isTopWinning
          ? 'WINNING'
          : entry.isMostLosing
          ? 'LOSING'
          : 'NEUTRAL';

        insertStmt.run(
          leagueKey,
          code || name,
          name,
          entry.country || null,
          Math.max(0, Math.round(entry.won || 0)),
          Math.max(0, Math.round(entry.lost || 0)),
          Math.max(0, Math.round(entry.voidCount || 0)),
          Math.max(0, Math.round(entry.settled || 0)),
          Number((entry.winRate ?? 0).toFixed(1)),
          Number((entry.lossRate ?? 0).toFixed(1)),
          Number((entry.wilsonScore ?? 0).toFixed(6)),
          Number((entry.lossWilsonScore ?? 0).toFixed(6)),
          category,
          entry.isTopWinning ? 1 : 0,
          entry.isTopWinning && entry.topWinningRank !== undefined ? entry.topWinningRank : null,
          entry.isMostLosing ? 1 : 0,
          entry.isMostLosing && entry.mostLosingRank !== undefined ? entry.mostLosingRank : null,
          now
        );

        persisted.push({
          leagueKey,
          code: code || name,
          name,
          country: entry.country || undefined,
          won: Math.max(0, Math.round(entry.won || 0)),
          lost: Math.max(0, Math.round(entry.lost || 0)),
          voidCount: Math.max(0, Math.round(entry.voidCount || 0)),
          settled: Math.max(0, Math.round(entry.settled || 0)),
          winRate: Number((entry.winRate ?? 0).toFixed(1)),
          lossRate: Number((entry.lossRate ?? 0).toFixed(1)),
          wilsonScore: Number((entry.wilsonScore ?? 0).toFixed(6)),
          lossWilsonScore: Number((entry.lossWilsonScore ?? 0).toFixed(6)),
          category,
          isTopWinning: Boolean(entry.isTopWinning),
          topWinningRank:
            entry.isTopWinning && entry.topWinningRank !== undefined
              ? entry.topWinningRank
              : undefined,
          isMostLosing: Boolean(entry.isMostLosing),
          mostLosingRank:
            entry.isMostLosing && entry.mostLosingRank !== undefined
              ? entry.mostLosingRank
              : undefined,
          updatedAt: now,
        });
      }
    });

    writeTx();
    notifyDbMutation();
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to persist league rankings:', err?.message);
  }

  return persisted;
}

export interface ImportedEvaluationOutcomeRecord {
  matchKey: string;
  cleanId?: string;
  matchSig?: string;
  league: string;
  leagueName: string;
  outcome: 'WON' | 'LOST' | 'VOID';
  matchDate: string;
}

const IMPORTED_EVAL_OUTCOMES_KEY = 'imported_league_evaluation_outcomes';
const MAX_IMPORTED_EVAL_OUTCOMES = 5000;

export function getImportedEvaluationOutcomes(): ImportedEvaluationOutcomeRecord[] {
  if (!isSqliteEnabled()) return [];
  try {
    const row = sqliteDb
      .prepare('SELECT value FROM app_settings WHERE key = ? LIMIT 1')
      .get(IMPORTED_EVAL_OUTCOMES_KEY) as { value?: string } | undefined;
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ImportedEvaluationOutcomeRecord =>
        Boolean(item) &&
        typeof item.matchKey === 'string' &&
        (item.outcome === 'WON' || item.outcome === 'LOST' || item.outcome === 'VOID') &&
        !isSimulationLeague(item.league, item.leagueName)
    );
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to read imported evaluation outcomes:', err?.message);
    return [];
  }
}

export function upsertImportedEvaluationOutcomes(
  items: ImportedEvaluationOutcomeRecord[]
): ImportedEvaluationOutcomeRecord[] {
  if (!isSqliteEnabled() || !items || items.length === 0) {
    return getImportedEvaluationOutcomes();
  }

  try {
    const existing = getImportedEvaluationOutcomes();
    const byKey = new Map<string, ImportedEvaluationOutcomeRecord>();

    for (const rec of existing) {
      byKey.set(rec.matchKey, rec);
    }

    for (const item of items) {
      if (
        !item ||
        !item.matchKey ||
        (item.outcome !== 'WON' && item.outcome !== 'LOST' && item.outcome !== 'VOID') ||
        isSimulationLeague(item.league, item.leagueName)
      ) {
        continue;
      }

      // Remove any older record referring to the same match via cleanId or matchSig so re-imports never double-count
      for (const [k, prev] of byKey.entries()) {
        if (
          k === item.matchKey ||
          (item.cleanId && prev.cleanId && prev.cleanId === item.cleanId) ||
          (item.matchSig && prev.matchSig && prev.matchSig === item.matchSig)
        ) {
          byKey.delete(k);
        }
      }

      byKey.set(item.matchKey, item);
    }

    let merged = Array.from(byKey.values());
    if (merged.length > MAX_IMPORTED_EVAL_OUTCOMES) {
      merged = merged.slice(merged.length - MAX_IMPORTED_EVAL_OUTCOMES);
    }

    sqliteDb
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run(IMPORTED_EVAL_OUTCOMES_KEY, JSON.stringify(merged));
    notifyDbMutation();
    return merged;
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to persist imported evaluation outcomes:', err?.message);
    return getImportedEvaluationOutcomes();
  }
}

export function clearImportedEvaluationOutcomesSync(): void {
  if (!isSqliteEnabled()) return;
  try {
    sqliteDb.prepare('DELETE FROM app_settings WHERE key = ?').run(IMPORTED_EVAL_OUTCOMES_KEY);
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to clear imported evaluation outcomes:', err?.message);
  }
}

export function recomputeAndPersistFromAccuracies(
  accMap: Map<string, LeagueAccuracyAggregateInput>,
  maxTopCount = 15
): PersistedLeaguePerformanceRecord[] {
  if (!isSqliteEnabled()) return [];
  const uniqueRecords = Array.from(new Set(accMap.values()));
  const ranked = consolidateAndRankLeagueAccuracies(uniqueRecords, maxTopCount);
  return savePersistedLeagueRankings(ranked);
}

export function clearPersistedLeagueRankingsSync(): void {
  if (!isSqliteEnabled()) return;
  try {
    sqliteDb.exec('DELETE FROM league_performance_rankings;');
    sqliteDb.prepare('DELETE FROM app_settings WHERE key = ?').run(IMPORTED_EVAL_OUTCOMES_KEY);
    notifyDbMutation();
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to clear league rankings:', err?.message);
  }
}

export function hasPersistedLeagueRankings(): boolean {
  if (!isSqliteEnabled()) return false;
  try {
    const row = sqliteDb
      .prepare('SELECT 1 AS present FROM league_performance_rankings LIMIT 1')
      .get() as { present?: number } | undefined;
    return Boolean(row?.present);
  } catch {
    return false;
  }
}

function mapPersistedLeagueRankingRow(r: any): PersistedLeaguePerformanceRecord {
  const isTopWinning = Boolean(r.is_top_winning);
  const isMostLosing = Boolean(r.is_most_losing);
  const category: LeaguePerformanceCategory =
    r.category === 'WINNING' || isTopWinning
      ? 'WINNING'
      : r.category === 'LOSING' || isMostLosing
      ? 'LOSING'
      : 'NEUTRAL';

  return {
    leagueKey: String(r.league_key),
    code: String(r.league_code),
    name: String(r.league_name),
    country: r.country ? String(r.country) : undefined,
    won: Number(r.won ?? 0),
    lost: Number(r.lost ?? 0),
    voidCount: Number(r.void_count ?? 0),
    settled: Number(r.settled ?? 0),
    winRate: Number(r.win_rate ?? 0),
    lossRate: Number(r.loss_rate ?? 0),
    wilsonScore: Number(r.wilson_score ?? 0),
    lossWilsonScore: Number(r.loss_wilson_score ?? 0),
    category,
    isTopWinning,
    topWinningRank:
      isTopWinning && r.top_winning_rank !== null && r.top_winning_rank !== undefined
        ? Number(r.top_winning_rank)
        : undefined,
    isMostLosing,
    mostLosingRank:
      isMostLosing && r.most_losing_rank !== null && r.most_losing_rank !== undefined
        ? Number(r.most_losing_rank)
        : undefined,
    updatedAt: String(r.updated_at || new Date().toISOString()),
  };
}

export function getPersistedLeagueRankingsFromDb(options?: {
  category?: LeaguePerformanceCategory;
}): PersistedLeaguePerformanceRecord[] {
  if (!isSqliteEnabled()) return [];
  try {
    const rows = (
      options?.category
        ? sqliteDb
            .prepare(
              `SELECT * FROM league_performance_rankings
               WHERE category = ?
               ORDER BY is_top_winning DESC, COALESCE(top_winning_rank, 9999) ASC,
                        is_most_losing DESC, COALESCE(most_losing_rank, 9999) ASC,
                        settled DESC, won DESC, league_name ASC`
            )
            .all(options.category)
        : sqliteDb
            .prepare(
              `SELECT * FROM league_performance_rankings
               ORDER BY is_top_winning DESC, COALESCE(top_winning_rank, 9999) ASC,
                        is_most_losing DESC, COALESCE(most_losing_rank, 9999) ASC,
                        settled DESC, won DESC, league_name ASC`
            )
            .all()
    ) as any[];

    return rows
      .map(mapPersistedLeagueRankingRow)
      .filter((r) => !isSimulationLeague(r.code, r.name, r.country));
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to read league rankings:', err?.message);
    return [];
  }
}

export function getPersistedTopWinningLeaguesFromDb(): PersistedLeaguePerformanceRecord[] {
  if (!isSqliteEnabled()) return [];
  try {
    const rows = sqliteDb
      .prepare(
        `SELECT * FROM league_performance_rankings
         WHERE is_top_winning = 1
         ORDER BY COALESCE(top_winning_rank, 9999) ASC, wilson_score DESC, won DESC, league_name ASC`
      )
      .all() as any[];

    return rows
      .map(mapPersistedLeagueRankingRow)
      .filter((r) => !isSimulationLeague(r.code, r.name, r.country));
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to read top winning leagues:', err?.message);
    return [];
  }
}

export function getPersistedMostLosingLeaguesFromDb(): PersistedLeaguePerformanceRecord[] {
  if (!isSqliteEnabled()) return [];
  try {
    const rows = sqliteDb
      .prepare(
        `SELECT * FROM league_performance_rankings
         WHERE is_most_losing = 1
         ORDER BY COALESCE(most_losing_rank, 9999) ASC, loss_wilson_score DESC, lost DESC, league_name ASC`
      )
      .all() as any[];

    return rows
      .map(mapPersistedLeagueRankingRow)
      .filter((r) => !isSimulationLeague(r.code, r.name, r.country));
  } catch (err: any) {
    console.warn('[LeaguePerformanceDB] Failed to read most losing leagues:', err?.message);
    return [];
  }
}

export function getPersistedTopWinningRefsFromDb(): TopWinningLeagueRef[] {
  return extractTopWinningRefs(getPersistedTopWinningLeaguesFromDb());
}

export function getPersistedMostLosingRefsFromDb(): MostLosingLeagueRef[] {
  return extractMostLosingRefs(getPersistedMostLosingLeaguesFromDb());
}

export function findPersistedLeagueRanking(
  rankings: PersistedLeaguePerformanceRecord[],
  leagueCode?: string,
  leagueName?: string,
  explicitCountry?: string
): PersistedLeaguePerformanceRecord | null {
  if (!rankings || rankings.length === 0) return null;
  const codeLower = String(leagueCode || '').trim().toLowerCase();
  const nameLower = String(leagueName || '').trim().toLowerCase();

  if (codeLower) {
    const exactCode = rankings.find((r) => r.code.toLowerCase() === codeLower);
    if (exactCode) return exactCode;
  }

  for (const r of rankings) {
    if (
      isFavoriteLeagueMatch(
        { code: r.code || r.name, name: r.name, country: r.country },
        leagueCode,
        leagueName,
        explicitCountry
      )
    ) {
      return r;
    }
  }

  if (nameLower) {
    return rankings.find((r) => r.name.toLowerCase() === nameLower) || null;
  }
  return null;
}
