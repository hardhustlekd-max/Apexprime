import fs from 'fs';
import path from 'path';

export type DataDirSource = 'DB_DIR' | 'DATA_DIR' | 'RAILWAY_VOLUME_MOUNT_PATH' | 'LOCAL_DATA';

export interface ResolvedDataDir {
  dir: string;
  source: DataDirSource;
}

/**
 * Resolves the single persistent storage directory shared by SQLite engine data,
 * Better Auth accounts (`auth.db`), and persistent session signing secrets.
 * Honors Railway's `RAILWAY_VOLUME_MOUNT_PATH` automatically when attached.
 */
export function resolvePersistentDataDir(): ResolvedDataDir {
  const dbDir = process.env.DB_DIR?.trim();
  if (dbDir) {
    return { dir: dbDir, source: 'DB_DIR' };
  }

  const dataDirEnv = process.env.DATA_DIR?.trim();
  if (dataDirEnv) {
    return { dir: dataDirEnv, source: 'DATA_DIR' };
  }

  const railwayVolume = process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
  if (railwayVolume) {
    return { dir: railwayVolume, source: 'RAILWAY_VOLUME_MOUNT_PATH' };
  }

  return { dir: path.join(process.cwd(), 'data'), source: 'LOCAL_DATA' };
}

export const RESOLVED_DATA_DIR = resolvePersistentDataDir();
export const PERSISTENT_DATA_DIR = RESOLVED_DATA_DIR.dir;

export function ensurePersistentDataDirExists(): string {
  if (!fs.existsSync(PERSISTENT_DATA_DIR)) {
    fs.mkdirSync(PERSISTENT_DATA_DIR, { recursive: true });
  }
  return PERSISTENT_DATA_DIR;
}
