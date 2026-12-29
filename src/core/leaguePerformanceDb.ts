import { isFavoriteLeagueMatch } from './favoriteLeagues.js';
import { cleanStr, getLeagueAliases, isSimulationLeague } from './leagueMapper.js';
import { evaluateMarketOutcome } from './marketEvaluator.js';
import { isSqliteEnabled, notifyDbMutation, sqliteDb } from './sqliteClient.js';
import {
  applyManualLeagueRankingOverrides,
  ManualLeagueRankingOverrideEntry,
  matchesManualLeagueOverride,
  rankTopWinningLeagues,
  TopWinningLeagueInput,
} from './topWinningLeagues.js';
import {
  LeaguePerformanceRankingsResponse,
  ManualLeagueRankingOverrideTier,
  PersistedLeaguePerformanceRecord,
} from './types.js';

const IMPORTED_LEAGUE_OUTCOMES_SETTINGS_KEY = 'imported_league_evaluation_outcomes';
const MANUAL_LEAGUE_RANKING_OVERRIDES_KEY = 'manual_league_ranking_overrides';

function buildLeagueLookupKeys(code?: string, name?: string, country?: string): string[] {
  const keys = new Set<string>();
  const cCode = cleanStr(code || '');
  if (cCode) keys.add(`c:${cCode}`);
  for (const alias of getLeagueAliases(code || '')) {
    const ca = cleanStr(alias);
    if (ca) keys.add(`c:${ca}`);
  }
  const cName = cleanStr(name || '');
  if (cName) keys.add(`n:${cName}`);
  const cCountry = cleanStr(country || '');
  if (cCountry && cName) keys.add(`c:${cCountry}_${cName}`);
  return Array.from(keys);
}

class LeagueBucketIndex<T> {
  private buckets = new Map<string, T[]>();

  find(
    toFavRef: (item: T) => { code: string; name: string; country?: string },
    code: string,
    name: string,
    country?: string
  ): T | undefined {
    const checked = new Set<T>();
    for (const k of buildLeagueLookupKeys(code, name, country)) {
      const list = this.buckets.get(k);
      if (!list) continue;
      for (const item of list) {
        if (checked.has(item)) continue;
        checked.add(item);
        if (isFavoriteLeagueMatch(toFavRef(item), code, name, country)) {
          return item;
        }
      }
    }
    return undefined;
  }

  add(item: T, code: string, name: string, country?: string): void {
    for (const k of buildLeagueLookupKeys(code, name, country)) {
      let list = this.buckets.get(k);
      if (!list) {
        list = [];
        this.buckets.set(k, list);
      }
      if (!list.includes(item)) {
        list.push(item);
      }
    }
  }
}

export interface ImportedLeagueOutcomeAggregate {
  leagueCode: string;
  leagueName: string;
  country?: string;
  won: number;
  lost: number;
  voidCount: number;
  updatedAt: string;
}

function parseCountryAndName(rawName: string): { name: string; country?: string } {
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

function buildCanonicalLeagueKey(code: string, name: string, country?: string): string {
  const c = String(country || '').trim().toLowerCase();
  const n = String(name || code || '').trim().toLowerCase();
  const cd = String(code || '').trim().toLowerCase();
  if (c && n) return `${c}::${n}`;
  if (n) return n;
  return cd || 'unknown_league';
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

class LeaguePerformanceDatabase {
  private readImportedOutcomesMap(): Map<string, ImportedLeagueOutcomeAggregate> {
    const map = new Map<string, ImportedLeagueOutcomeAggregate>();
    if (!isSqliteEnabled()) return map;
    try {
      const row = sqliteDb
        .prepare('SELECT value FROM app_settings WHERE key = ? AND deleted_at IS NULL LIMIT 1')
        .get(IMPORTED_LEAGUE_OUTCOMES_SETTINGS_KEY) as { value?: string } | undefined;
      const parsed = safeParseJson<Record<string, ImportedLeagueOutcomeAggregate>>(row?.value, {});
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && v.leagueName) {
            map.set(k, {
              leagueCode: String(v.leagueCode || v.leagueName),
              leagueName: String(v.leagueName),
              country: v.country ? String(v.country) : undefined,
              won: Number(v.won || 0),
              lost: Number(v.lost || 0),
              voidCount: Number(v.voidCount || 0),
              updatedAt: String(v.updatedAt || new Date().toISOString()),
            });
          }
        }
      }
    } catch {}
    return map;
  }

  private writeImportedOutcomesMap(map: Map<string, ImportedLeagueOutcomeAggregate>): void {
    if (!isSqliteEnabled()) return;
    try {
      const obj: Record<string, ImportedLeagueOutcomeAggregate> = {};
      for (const [k, v] of map.entries()) {
        obj[k] = v;
      }
      const nowMs = Date.now();
      sqliteDb
        .prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at, deleted_at) VALUES (?, ?, ?, NULL)')
        .run(IMPORTED_LEAGUE_OUTCOMES_SETTINGS_KEY, JSON.stringify(obj), nowMs);
    } catch (err: any) {
      console.warn('[LeaguePerformanceDB] Failed to persist imported league outcomes:', err?.message);
    }
  }

  private readManualOverridesMap(): Map<string, ManualLeagueRankingOverrideEntry> {
    const map = new Map<string, ManualLeagueRankingOverrideEntry>();
    if (!isSqliteEnabled()) return map;
    try {
      const row = sqliteDb
        .prepare('SELECT value FROM app_settings WHERE key = ? AND deleted_at IS NULL LIMIT 1')
        .get(MANUAL_LEAGUE_RANKING_OVERRIDES_KEY) as { value?: string } | undefined;
      const parsed = safeParseJson<Record<string, ManualLeagueRankingOverrideEntry>>(row?.value, {});
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (
            v &&
            typeof v === 'object' &&
            v.leagueName &&
            (v.tier === 'TOP_WINNING' || v.tier === 'MOST_LOSING' || v.tier === 'NEUTRAL')
          ) {
            map.set(k, {
              leagueKey: String(v.leagueKey || k),
              leagueCode: String(v.leagueCode || v.leagueName),
              leagueName: String(v.leagueName),
              country: v.country ? String(v.country) : undefined,
              tier: v.tier,
              updatedAt: String(v.updatedAt || new Date().toISOString()),
            });
          }
        }
      }
    } catch {}
    return map;
  }

  private writeManualOverridesMap(map: Map<string, ManualLeagueRankingOverrideEntry>): void {
    if (!isSqliteEnabled()) return;
    try {
      const obj: Record<string, ManualLeagueRankingOverrideEntry> = {};
      for (const [k, v] of map.entries()) {
        obj[k] = v;
      }
      const nowMs = Date.now();
      sqliteDb
        .prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at, deleted_at) VALUES (?, ?, ?, NULL)')
        .run(MANUAL_LEAGUE_RANKING_OVERRIDES_KEY, JSON.stringify(obj), nowMs);
    } catch (err: any) {
      console.warn('[LeaguePerformanceDB] Failed to persist manual league overrides:', err?.message);
    }
  }

  public setManualOverride(input: {
    leagueCode?: string;
    leagueName: string;
    country?: string;
    tier: ManualLeagueRankingOverrideTier | 'AUTO';
  }): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled()) return [];
    const rawName = String(input.leagueName || '').trim();
    if (!rawName) return this.getPersistedRankings(false);
    const parsedName = input.country ? { name: rawName, country: input.country } : parseCountryAndName(rawName);
    const leagueName = parsedName.name.trim();
    const country = (parsedName.country || input.country || '').trim() || undefined;
    const leagueCode = String(input.leagueCode || leagueName).trim() || leagueName;
    const key = buildCanonicalLeagueKey(leagueCode, leagueName, country);

    const map = this.readManualOverridesMap();
    // Remove any existing alias entry targeting the same league so overrides never conflict
    for (const [existingKey, existing] of Array.from(map.entries())) {
      if (
        existingKey === key ||
        matchesManualLeagueOverride(existing, leagueCode, leagueName, country)
      ) {
        map.delete(existingKey);
      }
    }

    if (input.tier !== 'AUTO') {
      map.set(key, {
        leagueKey: key,
        leagueCode,
        leagueName,
        country,
        tier: input.tier,
        updatedAt: new Date().toISOString(),
      });
    }

    this.writeManualOverridesMap(map);
    notifyDbMutation();
    return this.recomputeAndPersistRankings();
  }

  private collectDbLeagueOutcomes(): Array<{
    code: string;
    name: string;
    country?: string;
    won: number;
    lost: number;
    voidCount: number;
  }> {
    if (!isSqliteEnabled()) return [];
    type DbGroupItem = { code: string; name: string; country?: string; won: number; lost: number; voidCount: number };
    const grouped = new Map<string, DbGroupItem>();
    const index = new LeagueBucketIndex<DbGroupItem>();
    const toFavRef = (item: DbGroupItem) => ({ code: item.code || item.name, name: item.name, country: item.country });

    try {
      const iter = sqliteDb
        .prepare(
          `SELECT fixture_id, league, league_name, tip_key, home_score, away_score
           FROM predictions
           WHERE UPPER(status) = 'FINISHED'
             AND home_score IS NOT NULL
             AND away_score IS NOT NULL`
        )
        .iterate() as IterableIterator<any>;

      const jsonFallbackStmt = sqliteDb.prepare(
        `SELECT full_fixture_json FROM predictions WHERE fixture_id = ? LIMIT 1`
      );

      for (const r of iter) {
        if (isSimulationLeague(r.league, r.league_name)) continue;

        let tipKey = String(r.tip_key || '').trim();
        let leagueCode = String(r.league || '').trim();
        let rawLeagueName = String(r.league_name || leagueCode || '').trim();

        if (!tipKey && r.fixture_id) {
          try {
            const jRow = jsonFallbackStmt.get(r.fixture_id) as { full_fixture_json?: string } | undefined;
            if (jRow?.full_fixture_json) {
              const parsed = JSON.parse(jRow.full_fixture_json);
              tipKey =
                parsed?.mostLikelyOutcome?.marketKey ||
                parsed?.prediction?.mostLikelyOutcome?.marketKey ||
                'HOME_WIN';
              if (!leagueCode && parsed?.league) leagueCode = String(parsed.league);
              if (!rawLeagueName && parsed?.leagueName) rawLeagueName = String(parsed.leagueName);
            } else {
              tipKey = 'HOME_WIN';
            }
          } catch {
            tipKey = 'HOME_WIN';
          }
        }
        if (!tipKey) tipKey = 'HOME_WIN';

        const outcome = evaluateMarketOutcome(tipKey, Number(r.home_score), Number(r.away_score));
        if (outcome !== 'WON' && outcome !== 'LOST' && outcome !== 'VOID') continue;

        const parsed = parseCountryAndName(rawLeagueName || leagueCode || 'Unknown League');
        const name = parsed.name || leagueCode || 'Unknown League';
        const country = parsed.country;
        const code = leagueCode || name;

        let existing = index.find(toFavRef, code, name, country);
        if (!existing) {
          const k = buildCanonicalLeagueKey(code, name, country);
          existing = { code, name, country, won: 0, lost: 0, voidCount: 0 };
          grouped.set(k, existing);
          index.add(existing, code, name, country);
        }
        if (outcome === 'WON') existing.won += 1;
        else if (outcome === 'LOST') existing.lost += 1;
        else existing.voidCount += 1;
      }
    } catch (err: any) {
      console.warn('[LeaguePerformanceDB] Error collecting DB league outcomes:', err?.message);
    }

    return Array.from(grouped.values());
  }

  public recordImportedOutcomes(evaluatedItems: any[]): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled() || !Array.isArray(evaluatedItems) || evaluatedItems.length === 0) {
      return this.recomputeAndPersistRankings();
    }

    const now = new Date().toISOString();
    const map = this.readImportedOutcomesMap();

    // Aggregate counts by league for this imported evaluation batch and replace matched leagues' imported counts cleanly
    // so re-importing the same evaluation file updates counts idempotently instead of double-counting.
    const batchMap = new Map<string, ImportedLeagueOutcomeAggregate>();
    const batchIndex = new LeagueBucketIndex<ImportedLeagueOutcomeAggregate>();
    const toFavRef = (entry: ImportedLeagueOutcomeAggregate) => ({
      code: entry.leagueCode || entry.leagueName,
      name: entry.leagueName,
      country: entry.country,
    });

    for (const item of evaluatedItems) {
      const state = String(item?.evaluationState || '').toUpperCase();
      if (state !== 'WON' && state !== 'LOST' && state !== 'VOID') continue;
      if (isSimulationLeague(item?.league, item?.leagueName)) continue;

      const rawName = String(item?.leagueName || item?.league || 'Unknown League').trim();
      const parsed = parseCountryAndName(rawName);
      const name = parsed.name || String(item?.league || 'Unknown League').trim();
      const code = String(item?.league || name).trim();
      const country = parsed.country;

      let existingBatch = batchIndex.find(toFavRef, code, name, country);
      if (!existingBatch) {
        const key = buildCanonicalLeagueKey(code, name, country);
        existingBatch = {
          leagueCode: code,
          leagueName: name,
          country,
          won: 0,
          lost: 0,
          voidCount: 0,
          updatedAt: now,
        };
        batchMap.set(key, existingBatch);
        batchIndex.add(existingBatch, code, name, country);
      }

      if (state === 'WON') existingBatch.won += 1;
      else if (state === 'LOST') existingBatch.lost += 1;
      else existingBatch.voidCount += 1;
    }

    const existingMapIndex = new LeagueBucketIndex<{ key: string; entry: ImportedLeagueOutcomeAggregate }>();
    for (const [k, cur] of map.entries()) {
      existingMapIndex.add({ key: k, entry: cur }, cur.leagueCode, cur.leagueName, cur.country);
    }

    for (const [, batchEntry] of batchMap.entries()) {
      const matched = existingMapIndex.find(
        (pair) => toFavRef(pair.entry),
        batchEntry.leagueCode,
        batchEntry.leagueName,
        batchEntry.country
      );

      const key =
        matched?.key ||
        buildCanonicalLeagueKey(batchEntry.leagueCode, batchEntry.leagueName, batchEntry.country);
      map.set(key, batchEntry);
      if (!matched) {
        existingMapIndex.add({ key, entry: batchEntry }, batchEntry.leagueCode, batchEntry.leagueName, batchEntry.country);
      } else {
        matched.entry = batchEntry;
      }
    }

    this.writeImportedOutcomesMap(map);
    return this.recomputeAndPersistRankings();
  }

  public getImportedOutcomes(): ImportedLeagueOutcomeAggregate[] {
    return Array.from(this.readImportedOutcomesMap().values());
  }

  public clearImportedOutcomes(): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled()) return [];
    try {
      const nowMs = Date.now();
      sqliteDb
        .prepare('UPDATE app_settings SET deleted_at = ?, updated_at = ? WHERE key = ? AND deleted_at IS NULL')
        .run(nowMs, nowMs, IMPORTED_LEAGUE_OUTCOMES_SETTINGS_KEY);
    } catch {}
    return this.recomputeAndPersistRankings();
  }

  public clearAllRankings(): void {
    if (!isSqliteEnabled()) return;
    try {
      const nowMs = Date.now();
      sqliteDb
        .prepare('UPDATE league_performance_rankings SET deleted_at = ?, sync_updated_at = ? WHERE deleted_at IS NULL')
        .run(nowMs, nowMs);
      sqliteDb
        .prepare('UPDATE app_settings SET deleted_at = ?, updated_at = ? WHERE key = ? AND deleted_at IS NULL')
        .run(nowMs, nowMs, IMPORTED_LEAGUE_OUTCOMES_SETTINGS_KEY);
      sqliteDb
        .prepare('UPDATE app_settings SET deleted_at = ?, updated_at = ? WHERE key = ? AND deleted_at IS NULL')
        .run(nowMs, nowMs, MANUAL_LEAGUE_RANKING_OVERRIDES_KEY);
      notifyDbMutation();
    } catch (err: any) {
      console.warn('[LeaguePerformanceDB] Failed clearing rankings:', err?.message);
    }
  }

  public recomputeAndPersistRankings(): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled()) return [];

    const dbList = this.collectDbLeagueOutcomes();
    const importedMap = this.readImportedOutcomesMap();
    const importedList = Array.from(importedMap.values());
    const overridesMap = this.readManualOverridesMap();
    const overridesList = Array.from(overridesMap.values());

    interface MergedLeagueEntry {
      leagueKey: string;
      code: string;
      name: string;
      country?: string;
      dbWon: number;
      dbLost: number;
      dbVoid: number;
      importedWon: number;
      importedLost: number;
      importedVoid: number;
    }

    const merged: MergedLeagueEntry[] = [];
    const mergedIndex = new LeagueBucketIndex<MergedLeagueEntry>();
    const toMergedFavRef = (item: MergedLeagueEntry) => ({
      code: item.code || item.name,
      name: item.name,
      country: item.country,
    });

    for (const d of dbList) {
      const entry: MergedLeagueEntry = {
        leagueKey: buildCanonicalLeagueKey(d.code, d.name, d.country),
        code: d.code,
        name: d.name,
        country: d.country,
        dbWon: d.won,
        dbLost: d.lost,
        dbVoid: d.voidCount,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
      };
      merged.push(entry);
      mergedIndex.add(entry, entry.code, entry.name, entry.country);
    }

    for (const imp of importedList) {
      const existing = mergedIndex.find(toMergedFavRef, imp.leagueCode, imp.leagueName, imp.country);
      if (existing) {
        existing.importedWon += imp.won;
        existing.importedLost += imp.lost;
        existing.importedVoid += imp.voidCount;
      } else {
        const entry: MergedLeagueEntry = {
          leagueKey: buildCanonicalLeagueKey(imp.leagueCode, imp.leagueName, imp.country),
          code: imp.leagueCode,
          name: imp.leagueName,
          country: imp.country,
          dbWon: 0,
          dbLost: 0,
          dbVoid: 0,
          importedWon: imp.won,
          importedLost: imp.lost,
          importedVoid: imp.voidCount,
        };
        merged.push(entry);
        mergedIndex.add(entry, entry.code, entry.name, entry.country);
      }
    }

    // Ensure manually added TOP_WINNING / MOST_LOSING leagues appear even if they have 0 settled outcomes yet
    for (const ov of overridesList) {
      if (ov.tier !== 'TOP_WINNING' && ov.tier !== 'MOST_LOSING') continue;
      const existing = mergedIndex.find(toMergedFavRef, ov.leagueCode, ov.leagueName, ov.country);
      if (!existing) {
        const entry: MergedLeagueEntry = {
          leagueKey: ov.leagueKey || buildCanonicalLeagueKey(ov.leagueCode, ov.leagueName, ov.country),
          code: ov.leagueCode,
          name: ov.leagueName,
          country: ov.country,
          dbWon: 0,
          dbLost: 0,
          dbVoid: 0,
          importedWon: 0,
          importedLost: 0,
          importedVoid: 0,
        };
        merged.push(entry);
        mergedIndex.add(entry, entry.code, entry.name, entry.country);
      }
    }

    if (merged.length === 0) {
      try {
        const nowMs = Date.now();
        sqliteDb
          .prepare('UPDATE league_performance_rankings SET deleted_at = ?, sync_updated_at = ? WHERE deleted_at IS NULL')
          .run(nowMs, nowMs);
        notifyDbMutation();
      } catch {}
      return [];
    }

    const rankInputs: Array<
      TopWinningLeagueInput & {
        _merged: MergedLeagueEntry;
        manualOverride?: ManualLeagueRankingOverrideTier;
      }
    > = merged.map((m) => ({
      code: m.code,
      name: m.name,
      country: m.country,
      won: m.dbWon + m.importedWon,
      lost: m.dbLost + m.importedLost,
      voidCount: m.dbVoid + m.importedVoid,
      _merged: m,
    }));

    const ranked = applyManualLeagueRankingOverrides(
      rankTopWinningLeagues(rankInputs),
      overridesList
    );
    const now = new Date().toISOString();

    const records: PersistedLeaguePerformanceRecord[] = ranked.map((r) => ({
      leagueKey: r._merged.leagueKey,
      leagueCode: r._merged.code,
      leagueName: r._merged.name,
      country: r._merged.country,
      dbWon: r._merged.dbWon,
      dbLost: r._merged.dbLost,
      dbVoid: r._merged.dbVoid,
      importedWon: r._merged.importedWon,
      importedLost: r._merged.importedLost,
      importedVoid: r._merged.importedVoid,
      totalWon: r.won,
      totalLost: r.lost,
      totalVoid: r.voidCount,
      settledCount: r.settled,
      winRate: r.winRate,
      lossRate: r.lossRate,
      wilsonScore: r.wilsonScore,
      lossWilsonScore: r.lossWilsonScore,
      isTopWinning: r.isTopWinning,
      topWinningRank: r.topWinningRank,
      isMostLosing: r.isMostLosing,
      mostLosingRank: r.mostLosingRank,
      manualOverride: r.manualOverride,
      updatedAt: now,
    }));

    try {
      const nowMs = Date.now();
      const upsertStmt = sqliteDb.prepare(`
        INSERT OR REPLACE INTO league_performance_rankings (
          league_key, league_code, league_name, country,
          db_won, db_lost, db_void,
          imported_won, imported_lost, imported_void,
          total_won, total_lost, total_void,
          settled_count, win_rate, loss_rate, wilson_score, loss_wilson_score,
          is_top_winning, top_winning_rank, is_most_losing, most_losing_rank,
          updated_at, sync_updated_at, deleted_at
        ) VALUES (
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, NULL
        )
      `);

      const tx = sqliteDb.transaction(() => {
        sqliteDb
          .prepare('UPDATE league_performance_rankings SET deleted_at = ?, sync_updated_at = ? WHERE deleted_at IS NULL')
          .run(nowMs, nowMs);
        for (const rec of records) {
          upsertStmt.run(
            rec.leagueKey,
            rec.leagueCode,
            rec.leagueName,
            rec.country ?? null,
            rec.dbWon,
            rec.dbLost,
            rec.dbVoid,
            rec.importedWon,
            rec.importedLost,
            rec.importedVoid,
            rec.totalWon,
            rec.totalLost,
            rec.totalVoid,
            rec.settledCount,
            rec.winRate,
            rec.lossRate,
            rec.wilsonScore,
            rec.lossWilsonScore,
            rec.isTopWinning ? 1 : 0,
            rec.topWinningRank ?? null,
            rec.isMostLosing ? 1 : 0,
            rec.mostLosingRank ?? null,
            rec.updatedAt,
            nowMs
          );
        }
      });
      tx();
      notifyDbMutation();
    } catch (err: any) {
      console.warn('[LeaguePerformanceDB] Error persisting rankings:', err?.message);
    }

    return records;
  }

  public getPersistedRankings(ensurePopulated = true): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare(
          `SELECT * FROM league_performance_rankings
           WHERE deleted_at IS NULL
           ORDER BY is_top_winning DESC, COALESCE(top_winning_rank, 999) ASC,
                    is_most_losing DESC, COALESCE(most_losing_rank, 999) ASC,
                    win_rate DESC, settled_count DESC`
        )
        .all() as any[];

      if (rows.length === 0 && ensurePopulated) {
        const hasSettledDb = Boolean(
          sqliteDb
            .prepare(
              `SELECT 1 FROM predictions
               WHERE UPPER(status) = 'FINISHED'
                 AND home_score IS NOT NULL
                 AND away_score IS NOT NULL
               LIMIT 1`
            )
            .get()
        );
        const hasImported = this.readImportedOutcomesMap().size > 0;
        const hasManualOverrides = this.readManualOverridesMap().size > 0;
        if (!hasSettledDb && !hasImported && !hasManualOverrides) {
          return [];
        }
        return this.recomputeAndPersistRankings();
      }

      const overridesList = Array.from(this.readManualOverridesMap().values());
      return rows.map((r) => {
        const leagueCode = String(r.league_code || r.league_name);
        const leagueName = String(r.league_name);
        const country = r.country ? String(r.country) : undefined;
        const matchedOverride = overridesList.find((ov) =>
          matchesManualLeagueOverride(ov, leagueCode, leagueName, country)
        );
        return {
          leagueKey: String(r.league_key),
          leagueCode,
          leagueName,
          country,
          dbWon: Number(r.db_won || 0),
          dbLost: Number(r.db_lost || 0),
          dbVoid: Number(r.db_void || 0),
          importedWon: Number(r.imported_won || 0),
          importedLost: Number(r.imported_lost || 0),
          importedVoid: Number(r.imported_void || 0),
          totalWon: Number(r.total_won || 0),
          totalLost: Number(r.total_lost || 0),
          totalVoid: Number(r.total_void || 0),
          settledCount: Number(r.settled_count || 0),
          winRate: Number(r.win_rate || 0),
          lossRate: Number(r.loss_rate || 0),
          wilsonScore: Number(r.wilson_score || 0),
          lossWilsonScore: Number(r.loss_wilson_score || 0),
          isTopWinning: Boolean(r.is_top_winning),
          topWinningRank:
            r.top_winning_rank !== null && r.top_winning_rank !== undefined
              ? Number(r.top_winning_rank)
              : undefined,
          isMostLosing: Boolean(r.is_most_losing),
          mostLosingRank:
            r.most_losing_rank !== null && r.most_losing_rank !== undefined
              ? Number(r.most_losing_rank)
              : undefined,
          manualOverride: matchedOverride?.tier,
          updatedAt: String(r.updated_at || ''),
        };
      });
    } catch (err: any) {
      console.warn('[LeaguePerformanceDB] Failed loading persisted rankings:', err?.message);
      return [];
    }
  }

  public getResponse(): LeaguePerformanceRankingsResponse {
    if (!isSqliteEnabled()) {
      return {
        success: true,
        sqliteBlocked: true,
        totalLeagues: 0,
        topWinningCount: 0,
        mostLosingCount: 0,
        importedLeaguesCount: 0,
        manualOverridesCount: 0,
        rankings: [],
      };
    }
    const rankings = this.getPersistedRankings(true);
    const importedLeaguesCount = this.readImportedOutcomesMap().size;
    const manualOverridesCount = this.readManualOverridesMap().size;
    return {
      success: true,
      sqliteBlocked: false,
      totalLeagues: rankings.length,
      topWinningCount: rankings.filter((r) => r.isTopWinning).length,
      mostLosingCount: rankings.filter((r) => r.isMostLosing).length,
      importedLeaguesCount,
      manualOverridesCount,
      rankings,
    };
  }
}

export const leaguePerformanceDb = new LeaguePerformanceDatabase();
