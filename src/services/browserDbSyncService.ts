import {
  saveBrowserSqlite,
  getBrowserSqlite,
  getBrowserSqliteMetadata,
  hasBrowserSqlite,
  clearBrowserSqlite,
  type BrowserSqliteMetadata,
} from '../core/browserSqliteStore.js';
import { buildClientAuthHeaders } from '../lib/authClient.js';

export class BrowserDbSyncService {
  private static isSyncing = false;
  private static isRestoring = false;

  public static async getStoredMetadata(): Promise<BrowserSqliteMetadata | null> {
    return getBrowserSqliteMetadata();
  }

  public static async hasStoredDb(): Promise<boolean> {
    return hasBrowserSqlite();
  }

  public static async saveServerDbToBrowser(options?: {
    quiet?: boolean;
  }): Promise<{ success: boolean; metadata?: BrowserSqliteMetadata; error?: string }> {
    if (typeof window === 'undefined') {
      return { success: false, error: 'Browser environment required.' };
    }
    if (this.isSyncing) {
      return { success: false, error: 'Sync already in progress.' };
    }
    this.isSyncing = true;

    try {
      const res = await fetch('/api/settings/browser-db-export', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'include',
        headers: buildClientAuthHeaders({ Accept: 'application/x-sqlite3, application/json' }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        throw new Error(errJson?.error || `Failed to export server database (status ${res.status})`);
      }

      const buffer = await res.arrayBuffer();
      if (!buffer || buffer.byteLength < 100) {
        throw new Error('Received empty or corrupt database buffer from server.');
      }

      let tableCounts: Record<string, number> = {};
      try {
        const rawTableCounts = res.headers.get('x-table-counts');
        if (rawTableCounts) {
          tableCounts = JSON.parse(rawTableCounts);
        }
      } catch {}

      if (Object.keys(tableCounts).length === 0) {
        try {
          const statusRes = await fetch('/api/settings/browser-db-status', {
            cache: 'no-store',
            credentials: 'include',
            headers: buildClientAuthHeaders({ Accept: 'application/json' }),
          }).then((r) => r.json());
          if (statusRes?.success && statusRes.tableCounts) {
            tableCounts = statusRes.tableCounts;
          }
        } catch {}
      }

      const metadata = await saveBrowserSqlite(buffer, {
        tableCounts,
        predictionsCount: tableCounts['predictions'] || 0,
        upcomingCount: tableCounts['upcoming_fixtures'] || 0,
        historicalCount: tableCounts['historical_matches'] || 0,
      });

      window.dispatchEvent(new CustomEvent('browser-db-synced', { detail: metadata }));
      return { success: true, metadata };
    } catch (err: any) {
      if (!options?.quiet) {
        console.warn('[BrowserDbSyncService] saveServerDbToBrowser notice:', err?.message || err);
      }
      return { success: false, error: err?.message || 'Failed to save database to browser.' };
    } finally {
      this.isSyncing = false;
    }
  }

  public static async restoreBrowserDbToServer(): Promise<{
    success: boolean;
    message?: string;
    stats?: any;
    error?: string;
  }> {
    if (typeof window === 'undefined') {
      return { success: false, error: 'Browser environment required.' };
    }
    if (this.isRestoring) {
      return { success: false, error: 'Restore already in progress.' };
    }
    this.isRestoring = true;

    try {
      const record = await getBrowserSqlite();
      if (!record || !record.blob || record.blob.byteLength < 100) {
        return {
          success: false,
          error: 'No valid SQLite database is currently stored in this browser.',
        };
      }

      const res = await fetch('/api/settings/browser-db-restore', {
        method: 'POST',
        credentials: 'include',
        headers: buildClientAuthHeaders({
          'Content-Type': 'application/x-sqlite3',
          Accept: 'application/json',
        }),
        body: record.blob,
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Failed to restore database to server (status ${res.status})`);
      }

      const tableCounts = data.stats?.tableCounts;
      if (tableCounts && typeof tableCounts === 'object') {
        const nextMeta = await saveBrowserSqlite(record.blob, {
          name: record.metadata?.name || 'football_engine.db',
          tableCounts,
          predictionsCount: tableCounts['predictions'] || 0,
          upcomingCount: tableCounts['upcoming_fixtures'] || 0,
          historicalCount: tableCounts['historical_matches'] || 0,
        }).catch(() => null);
        if (nextMeta) {
          window.dispatchEvent(new CustomEvent('browser-db-synced', { detail: nextMeta }));
        }
      }

      window.dispatchEvent(new CustomEvent('browser-db-restored', { detail: data }));

      return {
        success: true,
        message: data.message || 'Database successfully restored from browser storage.',
        stats: data.stats,
      };
    } catch (err: any) {
      console.error('[BrowserDbSyncService] restoreBrowserDbToServer error:', err);
      return {
        success: false,
        error: err?.message || 'Failed to restore database to server.',
      };
    } finally {
      this.isRestoring = false;
    }
  }

  public static async autoSyncOnStartup(callbacks?: {
    onRestored?: (msg: string) => void;
    onSaved?: (msg: string) => void;
  }): Promise<{
    action: 'RESTORED' | 'SAVED' | 'UP_TO_DATE' | 'NONE';
    details?: string;
  }> {
    if (typeof window === 'undefined') {
      return { action: 'NONE' };
    }

    try {
      const [serverRes, browserMeta] = await Promise.all([
        fetch('/api/settings/browser-db-status', {
          cache: 'no-store',
          credentials: 'include',
          headers: buildClientAuthHeaders({ Accept: 'application/json' }),
        })
          .then((r) => r.json())
          .catch(() => null),
        getBrowserSqliteMetadata(),
      ]);

      if (!serverRes || !serverRes.success) {
        return { action: 'NONE' };
      }

      const serverNeedsRestore = Boolean(serverRes.needsBrowserRestore);
      const serverPreds = Number(serverRes.predictionsCount || 0);
      const serverUpcoming = Number(serverRes.upcomingCount || 0);
      const serverHistorical = Number(serverRes.historicalCount || 0);

      const browserPreds = Number(browserMeta?.predictionsCount || 0);
      const browserUpcoming = Number(browserMeta?.upcomingCount || 0);
      const browserHistorical = Number(browserMeta?.historicalCount || 0);

      const browserHasData = Boolean(
        browserMeta &&
          (browserPreds > 0 || browserUpcoming > 0 || browserHistorical > 0)
      );

      // Server DB is primary: only restore from browser IndexedDB as fallback when server DB is missing/empty
      const shouldRestoreFromBrowser =
        browserHasData &&
        (serverNeedsRestore ||
          (serverPreds === 0 && browserPreds > 0) ||
          (serverUpcoming === 0 && browserUpcoming > 0));

      if (shouldRestoreFromBrowser) {
        const restoreRes = await this.restoreBrowserDbToServer();
        if (restoreRes.success) {
          const tc = restoreRes.stats?.tableCounts || {};
          const restoredPreds = tc['predictions'] ?? browserPreds;
          const msg = `Restored database from browser fallback storage (${restoredPreds} predictions, ${browserMeta?.sizeMB ?? 0} MB).`;
          callbacks?.onRestored?.(msg);
          return { action: 'RESTORED', details: msg };
        }
      }

      const serverHasData = Boolean(
        serverRes.dbExists &&
          (serverPreds > 0 || serverUpcoming > 0 || serverHistorical > 0)
      );
      const serverHasMorePredictions = serverPreds > browserPreds;
      const serverHasMoreUpcomingWithoutClobberingPreds =
        browserPreds === 0 && serverUpcoming > browserUpcoming;

      if (
        serverHasData &&
        (!browserHasData || serverHasMorePredictions || serverHasMoreUpcomingWithoutClobberingPreds)
      ) {
        const saveRes = await this.saveServerDbToBrowser({ quiet: true });
        if (saveRes.success) {
          const msg = `Backed up database to browser IndexedDB (${saveRes.metadata?.sizeMB ?? 0} MB).`;
          callbacks?.onSaved?.(msg);
          return { action: 'SAVED', details: msg };
        }
      }

      return { action: 'UP_TO_DATE' };
    } catch (err: any) {
      console.warn('[BrowserDbSyncService] autoSyncOnStartup notice:', err?.message || err);
      return { action: 'NONE', details: err?.message };
    }
  }

  public static async downloadDbFile(): Promise<void> {
    if (typeof window === 'undefined') return;

    const record = await getBrowserSqlite();
    if (record && record.blob) {
      const blob = new Blob([record.blob], { type: 'application/x-sqlite3' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = record.metadata.name || 'football_engine.db';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }

    const link = document.createElement('a');
    link.href = '/api/settings/browser-db-export?download=1';
    link.download = 'football_engine.db';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  public static async importDbFile(file: File): Promise<{
    success: boolean;
    message?: string;
    error?: string;
  }> {
    if (!file) {
      return { success: false, error: 'No file provided.' };
    }

    try {
      const buffer = await file.arrayBuffer();
      if (!buffer || buffer.byteLength < 100) {
        return { success: false, error: 'File is empty or corrupted.' };
      }

      const header = new TextDecoder().decode(new Uint8Array(buffer.slice(0, 16)));
      if (!header.startsWith('SQLite format 3')) {
        return { success: false, error: 'Selected file is not a valid SQLite 3 database.' };
      }

      await saveBrowserSqlite(buffer, { name: file.name || 'football_engine.db' });
      const restoreRes = await this.restoreBrowserDbToServer();
      if (!restoreRes.success) {
        return {
          success: false,
          error: restoreRes.error || 'Imported file into browser, but failed to restore onto server.',
        };
      }

      const tc = restoreRes.stats?.tableCounts || {};
      const updatedMeta = await saveBrowserSqlite(buffer, {
        name: file.name || 'football_engine.db',
        tableCounts: tc,
        predictionsCount: tc['predictions'] || 0,
        upcomingCount: tc['upcoming_fixtures'] || 0,
        historicalCount: tc['historical_matches'] || 0,
      }).catch(() => null);

      if (updatedMeta) {
        window.dispatchEvent(new CustomEvent('browser-db-synced', { detail: updatedMeta }));
      }

      return {
        success: true,
        message: restoreRes.message || 'SQLite database imported and restored successfully.',
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Failed to import SQLite file.',
      };
    }
  }

  public static async clearStoredDb(): Promise<void> {
    await clearBrowserSqlite();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('browser-db-cleared'));
    }
  }
}
