/**
 * Browser-side IndexedDB persistence for SQLite database file (football_engine.db).
 * Keeps the full SQLite database safely stored in the user's browser IndexedDB so that
 * when dev server or Railway container restarts, the SQLite database is not lost or recreated.
 */

const DB_NAME = 'football_sqlite_browser_store';
const STORE_NAME = 'sqlite_storage';
const DB_VERSION = 1;
const STORAGE_KEY = 'active_sqlite_db';

export interface BrowserSqliteMetadata {
  savedAt: number;
  savedAtIso: string;
  sizeBytes: number;
  sizeMB: number;
  tableCounts: Record<string, number>;
  predictionsCount: number;
  upcomingCount: number;
  historicalCount: number;
  name: string;
}

export interface BrowserSqliteRecord {
  id: string;
  blob: ArrayBuffer;
  metadata: BrowserSqliteMetadata;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

export async function saveBrowserSqlite(
  buffer: ArrayBuffer,
  metadataPartial?: Partial<BrowserSqliteMetadata>
): Promise<BrowserSqliteMetadata> {
  const db = await openDb();
  if (!db) {
    throw new Error('IndexedDB is unavailable in this environment.');
  }

  const sizeBytes = buffer.byteLength;
  const sizeMB = Number((sizeBytes / (1024 * 1024)).toFixed(2));
  const now = Date.now();

  const metadata: BrowserSqliteMetadata = {
    savedAt: now,
    savedAtIso: new Date(now).toISOString(),
    sizeBytes,
    sizeMB,
    tableCounts: metadataPartial?.tableCounts || {},
    predictionsCount:
      metadataPartial?.predictionsCount ??
      metadataPartial?.tableCounts?.['predictions'] ??
      0,
    upcomingCount:
      metadataPartial?.upcomingCount ??
      metadataPartial?.tableCounts?.['upcoming_fixtures'] ??
      0,
    historicalCount:
      metadataPartial?.historicalCount ??
      metadataPartial?.tableCounts?.['historical_matches'] ??
      0,
    name: metadataPartial?.name || 'football_engine.db',
  };

  const record: BrowserSqliteRecord = {
    id: STORAGE_KEY,
    blob: buffer,
    metadata,
  };

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(record);

      req.onsuccess = () => {
        resolve(metadata);
      };

      req.onerror = () => {
        reject(req.error || new Error('Failed to save SQLite database to IndexedDB.'));
      };

      tx.onerror = () => {
        reject(tx.error || new Error('IndexedDB transaction failed.'));
      };
    } catch (err) {
      reject(err);
    }
  });
}

export async function getBrowserSqlite(): Promise<BrowserSqliteRecord | null> {
  const db = await openDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(STORAGE_KEY);

      req.onsuccess = () => {
        const result = req.result as BrowserSqliteRecord | undefined;
        if (result && result.blob) {
          resolve(result);
        } else {
          resolve(null);
        }
      };

      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getBrowserSqliteMetadata(): Promise<BrowserSqliteMetadata | null> {
  const record = await getBrowserSqlite();
  return record?.metadata || null;
}

export async function hasBrowserSqlite(): Promise<boolean> {
  const record = await getBrowserSqlite();
  return Boolean(record && record.blob && record.blob.byteLength > 100);
}

export async function clearBrowserSqlite(): Promise<void> {
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(STORAGE_KEY);

      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
    } catch (err) {
      reject(err);
    }
  });
}
