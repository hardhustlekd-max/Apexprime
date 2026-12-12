import fs from 'fs';
import os from 'os';
import path from 'path';

export type PersistentDataDirSource =
  | 'DB_DIR'
  | 'DATA_DIR'
  | 'RAILWAY_VOLUME_MOUNT_PATH'
  | 'RAILWAY_DEFAULT_VOLUME'
  | 'LOCAL_DATA_DIR'
  | 'TMP_FALLBACK_DIR';

function isWritableDir(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) return false;
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function tryEnsureWritableDir(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePersistentDataDir(): {
  dir: string;
  source: PersistentDataDirSource;
  isRailwayVolume: boolean;
} {
  const hasRailwayEnv = Boolean(
    process.env.RAILWAY_ENVIRONMENT ||
      process.env.RAILWAY_SERVICE_ID ||
      process.env.RAILWAY_PROJECT_ID
  );

  const dbDir = process.env.DB_DIR?.trim();
  if (dbDir && tryEnsureWritableDir(dbDir)) {
    return {
      dir: dbDir,
      source: 'DB_DIR',
      isRailwayVolume: Boolean(
        process.env.RAILWAY_VOLUME_MOUNT_PATH ||
          hasRailwayEnv ||
          dbDir.startsWith('/data')
      ),
    };
  }

  const dataDir = process.env.DATA_DIR?.trim();
  if (dataDir && tryEnsureWritableDir(dataDir)) {
    return {
      dir: dataDir,
      source: 'DATA_DIR',
      isRailwayVolume: Boolean(
        process.env.RAILWAY_VOLUME_MOUNT_PATH ||
          hasRailwayEnv ||
          dataDir.startsWith('/data')
      ),
    };
  }

  const railwayMount = process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
  if (railwayMount && tryEnsureWritableDir(railwayMount)) {
    return {
      dir: railwayMount,
      source: 'RAILWAY_VOLUME_MOUNT_PATH',
      isRailwayVolume: true,
    };
  }

  if (hasRailwayEnv && isWritableDir('/data')) {
    return {
      dir: '/data',
      source: 'RAILWAY_DEFAULT_VOLUME',
      isRailwayVolume: true,
    };
  }

  const localDir = path.join(process.cwd(), 'data');
  if (tryEnsureWritableDir(localDir)) {
    return {
      dir: localDir,
      source: 'LOCAL_DATA_DIR',
      isRailwayVolume: false,
    };
  }

  const tmpFallback = path.join(os.tmpdir(), 'football-engine-data');
  tryEnsureWritableDir(tmpFallback);
  console.warn(`[DataDir] Falling back to writable temporary directory: ${tmpFallback}`);
  return {
    dir: tmpFallback,
    source: 'TMP_FALLBACK_DIR',
    isRailwayVolume: false,
  };
}

const resolved = resolvePersistentDataDir();

export const PERSISTENT_DATA_DIR = resolved.dir;
export const DATA_DIR_SOURCE = resolved.source;

export function isRailwayVolumeMounted(): boolean {
  return resolved.isRailwayVolume;
}

export function ensurePersistentDataDir(): string {
  try {
    if (!fs.existsSync(PERSISTENT_DATA_DIR)) {
      fs.mkdirSync(PERSISTENT_DATA_DIR, { recursive: true });
    }
  } catch (err: any) {
    console.warn(`[DataDir] Could not ensure directory ${PERSISTENT_DATA_DIR}:`, err?.message || err);
  }
  return PERSISTENT_DATA_DIR;
}

export function getPersistentStorageInfo(): {
  dataDir: string;
  source: PersistentDataDirSource;
  isRailwayVolume: boolean;
  railwayVolumeMountPath: string | null;
  footballDbPath: string;
  authDbPath: string;
  browserStorageSupported: boolean;
} {
  return {
    dataDir: PERSISTENT_DATA_DIR,
    source: DATA_DIR_SOURCE,
    isRailwayVolume: resolved.isRailwayVolume,
    railwayVolumeMountPath: process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim() || null,
    footballDbPath: path.join(PERSISTENT_DATA_DIR, 'football_engine.db'),
    authDbPath: path.join(PERSISTENT_DATA_DIR, 'auth.db'),
    browserStorageSupported: true,
  };
}

export function getPersistentVolumeUsage(): {
  dataDir: string;
  totalBytes: number;
  totalMB: number;
  volumeLimitMB: number;
  usagePct: number;
  nearLimit: boolean;
  filesCount: number;
} {
  const volumeLimitMB = 500;
  let totalBytes = 0;
  let filesCount = 0;
  try {
    if (fs.existsSync(PERSISTENT_DATA_DIR)) {
      const entries = fs.readdirSync(PERSISTENT_DATA_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        try {
          const st = fs.statSync(path.join(PERSISTENT_DATA_DIR, entry.name));
          totalBytes += st.size;
          filesCount += 1;
        } catch {}
      }
    }
  } catch {}

  const totalMB = Number((totalBytes / (1024 * 1024)).toFixed(2));
  const usagePct = Number(Math.min(100, (totalMB / volumeLimitMB) * 100).toFixed(1));
  return {
    dataDir: PERSISTENT_DATA_DIR,
    totalBytes,
    totalMB,
    volumeLimitMB,
    usagePct,
    nearLimit: usagePct >= 75,
    filesCount,
  };
}

