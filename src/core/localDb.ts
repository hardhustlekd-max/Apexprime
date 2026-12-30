import Dexie, { Table } from 'dexie';
import { EngineSettings, FavoriteLeagueEntry, LeagueStandingTable, SlipBet } from './types.js';

export const LOCAL_DB_NAME = 'apex_local_first_v1';

export type SyncTableName =
  | 'bets'
  | 'app_settings'
  | 'user_preferences'
  | 'featured_tip_legs'
  | 'featured_accumulators'
  | 'league_standings'
  | 'league_performance_rankings';

export type SyncAction = 'create' | 'upsert' | 'update' | 'delete';

export interface LocalBetRecord extends SlipBet {
  updated_at?: number;
  deleted_at?: number | null;
}

export interface LocalAppSettingRecord {
  key: string;
  value: EngineSettings | Record<string, any> | string | any;
  updated_at: number;
  deleted_at?: number | null;
}

export interface LocalUserPreferenceRecord {
  userId: string;
  colorTheme?: string;
  favoriteLeagues?: FavoriteLeagueEntry[];
  updatedAt?: string;
  updated_at: number;
  deleted_at?: number | null;
}

export interface LocalFeaturedLegRecord {
  id: string;
  batch_date?: string;
  fixture_id?: string;
  status?: string;
  updated_at?: number;
  deleted_at?: number | null;
  [key: string]: any;
}

export interface LocalFeaturedAccaRecord {
  id: string;
  batch_date?: string;
  tier?: string;
  status?: string;
  updated_at?: number;
  deleted_at?: number | null;
  [key: string]: any;
}

export interface LocalLeagueStandingRecord extends LeagueStandingTable {
  updated_at?: number;
  deleted_at?: number | null;
}

export interface LocalLeagueRankingRecord {
  leagueKey: string;
  leagueCode: string;
  leagueName: string;
  country?: string;
  dbWon: number;
  dbLost: number;
  dbVoid: number;
  importedWon: number;
  importedLost: number;
  importedVoid: number;
  totalWon: number;
  totalLost: number;
  totalVoid: number;
  settledCount: number;
  winRate: number;
  lossRate: number;
  wilsonScore: number;
  lossWilsonScore: number;
  isTopWinning: boolean;
  topWinningRank?: number;
  isMostLosing: boolean;
  mostLosingRank?: number;
  updatedAt?: string;
  updated_at?: number;
  deleted_at?: number | null;
}

export interface SyncOutboxItem {
  id?: number;
  table: SyncTableName;
  recordId: string;
  action: SyncAction;
  payload: Record<string, any>;
  timestamp: number;
  attempts?: number;
}

export interface SyncMetaRecord {
  key: string;
  value: number | string | null;
}

/**
 * One row per cached server payload (fixtures query, history, standings,
 * featured tips, leagues, bets). This is the cross-close cache: unlike
 * sessionStorage it survives closing and reopening the app, so the UI can
 * paint from it before the first server fetch completes.
 */
export interface CachedPayloadRecord {
  key: string;
  payload: unknown;
  updated_at: number;
}

export class ApexLocalDB extends Dexie {
  bets!: Table<LocalBetRecord, string>;
  app_settings!: Table<LocalAppSettingRecord, string>;
  user_preferences!: Table<LocalUserPreferenceRecord, string>;
  featured_tip_legs!: Table<LocalFeaturedLegRecord, string>;
  featured_accumulators!: Table<LocalFeaturedAccaRecord, string>;
  league_standings!: Table<LocalLeagueStandingRecord, string>;
  league_performance_rankings!: Table<LocalLeagueRankingRecord, string>;
  sync_outbox!: Table<SyncOutboxItem, number>;
  sync_meta!: Table<SyncMetaRecord, string>;
  cached_payloads!: Table<CachedPayloadRecord, string>;

  constructor() {
    super(LOCAL_DB_NAME);
    this.version(1).stores({
      bets: 'id, userId, status, placedAt, updated_at, deleted_at',
      app_settings: 'key, updated_at, deleted_at',
      user_preferences: 'userId, updated_at, deleted_at',
      featured_tip_legs: 'id, batch_date, fixture_id, status, updated_at, deleted_at',
      featured_accumulators: 'id, batch_date, tier, status, updated_at, deleted_at',
      league_standings: 'leagueCode, leagueName, updated_at, deleted_at',
      league_performance_rankings: 'leagueKey, leagueCode, isTopWinning, isMostLosing, updated_at, deleted_at',
      sync_outbox: '++id, table, action, payload, timestamp, recordId',
      sync_meta: 'key',
    });
    // v2 adds only the cross-close payload cache; every v1 store is unchanged.
    this.version(2).stores({
      bets: 'id, userId, status, placedAt, updated_at, deleted_at',
      app_settings: 'key, updated_at, deleted_at',
      user_preferences: 'userId, updated_at, deleted_at',
      featured_tip_legs: 'id, batch_date, fixture_id, status, updated_at, deleted_at',
      featured_accumulators: 'id, batch_date, tier, status, updated_at, deleted_at',
      league_standings: 'leagueCode, leagueName, updated_at, deleted_at',
      league_performance_rankings: 'leagueKey, leagueCode, isTopWinning, isMostLosing, updated_at, deleted_at',
      sync_outbox: '++id, table, action, payload, timestamp, recordId',
      sync_meta: 'key',
      cached_payloads: 'key, updated_at',
    });
  }
}

export const hasIndexedDbSupport = (): boolean =>
  typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';

export const localDb = new ApexLocalDB();

/**
 * Generates a collision-resistant UUID v4 on the client for offline-first record creation.
 */
export function generateUuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {}
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {}
  return `id-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}
