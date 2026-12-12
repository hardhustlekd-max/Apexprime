export interface BrowserSqliteMetadata {
  sizeBytes: number;
  sizeMB: string;
  updatedAt: string;
  predictionsCount: number;
  upcomingCount: number;
  historicalCount: number;
  tableCounts?: Record<string, number>;
}

interface StoredSqliteRecord {
  buffer: ArrayBuffer;
  metadata: BrowserSqliteMetadata;
}

const DB_NAME = 'football_engine_sqlite_backup';
const DB_VERSION = 1;
const STORE_NAME = 'sqlite_blobs';
const PRIMARY_KEY = 'football_engine_db';

function openBackupDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getBrowserSqliteRecord(): Promise<StoredSqliteRecord | null> {
  const db = await openBackupDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(PRIMARY_KEY);
      req.onsuccess = () => {
        const val = req.result as StoredSqliteRecord | undefined;
        if (val && val.buffer instanceof ArrayBuffer && val.metadata) {
          resolve(val);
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
  const rec = await getBrowserSqliteRecord();
  return rec?.metadata || null;
}

export async function saveBrowserSqliteRecord(
  buffer: ArrayBuffer,
  metadata: BrowserSqliteMetadata
): Promise<boolean> {
  const db = await openBackupDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ buffer, metadata } satisfies StoredSqliteRecord, PRIMARY_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function clearBrowserSqliteRecord(): Promise<void> {
  const db = await openBackupDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(PRIMARY_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
