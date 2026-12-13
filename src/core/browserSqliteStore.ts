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
const KNOWN_APP_INDEXED_DBS = [
  'football_engine_sqlite_backup',
  'football_engine_cache',
  'keyval-store',
];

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

function safeCloseDb(db: IDBDatabase | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {}
}

export async function getBrowserSqliteRecord(): Promise<StoredSqliteRecord | null> {
  const db = await openBackupDb();
  if (!db) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: StoredSqliteRecord | null) => {
      if (settled) return;
      settled = true;
      safeCloseDb(db);
      resolve(value);
    };
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(PRIMARY_KEY);
      let record: StoredSqliteRecord | null = null;
      req.onsuccess = () => {
        const val = req.result as StoredSqliteRecord | undefined;
        if (val && val.buffer instanceof ArrayBuffer && val.metadata) {
          record = val;
        }
      };
      req.onerror = () => finish(null);
      tx.oncomplete = () => finish(record);
      tx.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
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
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      safeCloseDb(db);
      resolve(ok);
    };
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ buffer, metadata } satisfies StoredSqliteRecord, PRIMARY_KEY);
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
    } catch {
      finish(false);
    }
  });
}

export async function clearBrowserSqliteRecord(): Promise<void> {
  const db = await openBackupDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      safeCloseDb(db);
      resolve();
    };
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(PRIMARY_KEY);
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

function deleteIndexedDbByName(name: string): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB || !name) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 1500);
    try {
      const req = window.indexedDB.deleteDatabase(name);
      req.onsuccess = done;
      req.onerror = done;
      req.onblocked = done;
    } catch {
      done();
    }
  });
}

export async function wipeAllBrowserIndexedDbs(): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB) return;

  await clearBrowserSqliteRecord().catch(() => {});

  const names = new Set<string>(KNOWN_APP_INDEXED_DBS);
  if (typeof window.indexedDB.databases === 'function') {
    try {
      const dbs = await window.indexedDB.databases();
      for (const dbInfo of dbs) {
        if (dbInfo.name && !dbInfo.name.startsWith('workbox-')) {
          names.add(dbInfo.name);
        }
      }
    } catch {}
  }

  await Promise.all(Array.from(names).map((name) => deleteIndexedDbByName(name)));
}
