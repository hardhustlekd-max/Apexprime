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
  if (dbDir) {
    const resolvedPath = path.resolve(dbDir);
    if (tryEnsureWritableDir(resolvedPath)) {
      return {
        dir: resolvedPath,
        source: 'DB_DIR',
        isRailwayVolume: Boolean(
          process.env.RAILWAY_VOLUME_MOUNT_PATH ||
            hasRailwayEnv ||
            resolvedPath.startsWith('/data')
        ),
      };
    }
  }

  const dataDir = process.env.DATA_DIR?.trim();
  if (dataDir) {
    const resolvedPath = path.resolve(dataDir);
    if (tryEnsureWritableDir(resolvedPath)) {
      return {
        dir: resolvedPath,
        source: 'DATA_DIR',
        isRailwayVolume: Boolean(
          process.env.RAILWAY_VOLUME_MOUNT_PATH ||
            hasRailwayEnv ||
            resolvedPath.startsWith('/data')
        ),
      };
    }
  }

  const railwayMount = process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
  if (railwayMount) {
    const resolvedPath = path.resolve(railwayMount);
    if (tryEnsureWritableDir(resolvedPath)) {
      return {
        dir: resolvedPath,
        source: 'RAILWAY_VOLUME_MOUNT_PATH',
        isRailwayVolume: true,
      };
    }
  }

  if (hasRailwayEnv && isWritableDir('/data')) {
    return {
      dir: '/data',
      source: 'RAILWAY_DEFAULT_VOLUME',
      isRailwayVolume: true,
    };
  }

  const localDir = path.resolve(process.cwd(), 'data');
  if (tryEnsureWritableDir(localDir)) {
    return {
      dir: localDir,
      source: 'LOCAL_DATA_DIR',
      isRailwayVolume: false,
    };
  }

  const tmpFallback = path.resolve(os.tmpdir(), 'football-engine-data');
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

/**
 * Automatically seeds an empty or newly mounted volume with bundled repository template databases
 */
export function seedPersistentVolumeIfNeeded(targetDir: string = PERSISTENT_DATA_DIR): void {
  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const targetDbPath = path.join(targetDir, 'football_engine.db');
    const targetDbStat = fs.existsSync(targetDbPath) ? fs.statSync(targetDbPath) : null;
    const targetDbEmpty = !targetDbStat || targetDbStat.size === 0;

    const candidateDirs = [
      path.resolve('/app/data_seed'),
      path.resolve('/app/data'),
      path.resolve(process.cwd(), 'data_seed'),
      path.resolve(process.cwd(), 'data'),
    ];

    let foundSeedDir: string | null = null;
    for (const dir of candidateDirs) {
      if (path.resolve(dir) === path.resolve(targetDir)) continue;
      const candidateDb = path.join(dir, 'football_engine.db');
      if (fs.existsSync(candidateDb)) {
        try {
          const st = fs.statSync(candidateDb);
          if (st.size > 100_000) {
            foundSeedDir = dir;
            break;
          }
        } catch {}
      }
    }

    if (targetDbEmpty && foundSeedDir) {
      console.log(`[Storage] Target volume at ${targetDir} has no active database. Seeding from bundled template at ${foundSeedDir}...`);
      const seedFiles = [
        'football_engine.db',
        'auth.db',
        '.load_data_gate.json',
        '.better-auth-secret',
      ];
      for (const fileName of seedFiles) {
        const srcFile = path.join(foundSeedDir, fileName);
        const destFile = path.join(targetDir, fileName);
        if (fs.existsSync(srcFile) && !fs.existsSync(destFile)) {
          try {
            fs.copyFileSync(srcFile, destFile);
            const copiedSize = (fs.statSync(destFile).size / (1024 * 1024)).toFixed(2);
            console.log(`[Storage] Successfully seeded ${fileName} (${copiedSize} MB) -> ${destFile}`);
          } catch (err: any) {
            console.warn(`[Storage] Notice copying seed ${fileName}:`, err?.message);
          }
        }
      }
    }
  } catch (err: any) {
    console.warn('[Storage] Notice during volume seed check:', err?.message || err);
  }
}

// Ensure target directory exists and is seeded with baseline databases if empty
seedPersistentVolumeIfNeeded(PERSISTENT_DATA_DIR);

export function ensurePersistentDataDir(): string {
  try {
    if (!fs.existsSync(PERSISTENT_DATA_DIR)) {
      fs.mkdirSync(PERSISTENT_DATA_DIR, { recursive: true });
    }
    seedPersistentVolumeIfNeeded(PERSISTENT_DATA_DIR);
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

export interface VolumeHealthProbe {
  dataDir: string;
  source: PersistentDataDirSource;
  isRailwayVolume: boolean;
  mounted: boolean;
  writable: boolean;
  ready: boolean;
  dbExists: boolean;
  dbSizeBytes: number;
}

/**
 * Lightweight, non-mutating check of the persistent volume mount and database file.
 * Used by /api/health and startup readiness checks so clients wait until the Railway volume is live.
 */
export function probePersistentVolumeHealth(): VolumeHealthProbe {
  const dbPath = path.join(PERSISTENT_DATA_DIR, 'football_engine.db');
  let mounted = false;
  let writable = false;
  let dbExists = false;
  let dbSizeBytes = 0;

  try {
    mounted = fs.existsSync(PERSISTENT_DATA_DIR);
    if (mounted) {
      fs.accessSync(PERSISTENT_DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
      writable = true;
    }
  } catch {
    writable = false;
  }

  try {
    if (mounted && fs.existsSync(dbPath)) {
      const st = fs.statSync(dbPath);
      dbExists = st.isFile();
      dbSizeBytes = st.size;
    }
  } catch {
    dbExists = false;
    dbSizeBytes = 0;
  }

  return {
    dataDir: PERSISTENT_DATA_DIR,
    source: DATA_DIR_SOURCE,
    isRailwayVolume: resolved.isRailwayVolume,
    mounted,
    writable,
    ready: mounted && writable,
    dbExists,
    dbSizeBytes,
  };
}

let cachedVolumeUsage: {
  measuredAt: number;
  value: {
    dataDir: string;
    totalBytes: number;
    totalMB: number;
    volumeLimitMB: number;
    usagePct: number;
    nearLimit: boolean;
    filesCount: number;
  };
} | null = null;
const VOLUME_USAGE_CACHE_TTL_MS = 60_000;

export function getPersistentVolumeUsage(options?: { forceFresh?: boolean }): {
  dataDir: string;
  totalBytes: number;
  totalMB: number;
  volumeLimitMB: number;
  usagePct: number;
  nearLimit: boolean;
  filesCount: number;
} {
  const now = Date.now();
  if (!options?.forceFresh && cachedVolumeUsage && now - cachedVolumeUsage.measuredAt < VOLUME_USAGE_CACHE_TTL_MS) {
    return cachedVolumeUsage.value;
  }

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
  const value = {
    dataDir: PERSISTENT_DATA_DIR,
    totalBytes,
    totalMB,
    volumeLimitMB,
    usagePct,
    nearLimit: usagePct >= 75,
    filesCount,
  };
  cachedVolumeUsage = { measuredAt: now, value };
  return value;
}

