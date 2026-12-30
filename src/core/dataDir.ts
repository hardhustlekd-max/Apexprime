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

/**
 * The one and only persistent location on Railway: the volume mounted at
 * /data. This is a hard constant, not a default — the resolver never
 * accepts any other Railway data directory, and /app/data does not exist
 * as a data location anywhere in the app anymore.
 */
export const RAILWAY_VOLUME_DIR = '/data';

/** True when the process is running on Railway (any Railway env var present). */
export function isRailwayEnvironment(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(
    env.RAILWAY_ENVIRONMENT ||
      env.RAILWAY_SERVICE_ID ||
      env.RAILWAY_PROJECT_ID ||
      env.RAILWAY_VOLUME_MOUNT_PATH
  );
}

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

export interface DataDirProbes {
  isWritableDir: (dirPath: string) => boolean;
  tryEnsureWritableDir: (dirPath: string) => boolean;
  existsSync: (path: string) => boolean;
  /** Reads /proc/mounts; returns null when it cannot be read (non-Linux). */
  readProcMounts: () => string | null;
}

const realProbes: DataDirProbes = {
  isWritableDir,
  tryEnsureWritableDir,
  existsSync: (p: string) => fs.existsSync(p),
  readProcMounts: () => {
    try {
      return fs.readFileSync('/proc/mounts', 'utf8');
    } catch {
      return null;
    }
  },
};

/**
 * Best-effort check whether `dirPath` is a real mount point (a Railway
 * volume), by looking it up in /proc/mounts. Returns null when the mount
 * table cannot be read, so callers can distinguish "not a mount" from
 * "cannot tell". Never throws.
 */
export function isMountPoint(dirPath: string, probes: DataDirProbes = realProbes): boolean | null {
  const mounts = probes.readProcMounts();
  if (mounts === null) return null;
  const target = path.resolve(dirPath);
  for (const line of mounts.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 2) continue;
    const mountPoint = fields[1].replace(/\\040/g, ' ').replace(/\\011/g, '\t');
    if (path.resolve(mountPoint) === target) return true;
  }
  return false;
}

export interface ResolvedDataDir {
  dir: string;
  source: PersistentDataDirSource;
  isRailwayVolume: boolean;
  /** True when the resolved dir was verified as a real mount point. Null when it could not be checked. */
  isMountPoint: boolean | null;
}

/**
 * Testable core of the data-dir resolution. `env` and `probes` are injected
 * so tests can simulate Railway / local layouts without touching the disk.
 *
 * THE RULE THAT MATTERS (Railway): the database lives ONLY on the Railway
 * volume mounted at /data (RAILWAY_VOLUME_MOUNT_PATH === '/data', verified
 * as a real mount point in /proc/mounts). There is no fallback on Railway:
 * not /app/data, not ./data, not a temp dir, not a volume mounted at any
 * other path, and not a plain writable /data directory that is not a mount.
 * If any of that is not true, this THROWS and the process never starts.
 * The old fallback is exactly how databases were "removed on every
 * deployment": the app wrote to /app/data inside the ephemeral container,
 * the next deploy built a fresh container with an empty /app/data, and the
 * database was gone — while /api/health still reported the volume as ready,
 * because it only checked that the directory exists and is writable.
 *
 * Local (non-Railway) behaviour is the ONLY place a fallback exists:
 * ./data for local dev, then a temp dir as a last resort. That fallback is
 * local-only and is never reached on Railway, because the Railway branch
 * above throws first.
 */
export function resolveDataDirInternal(
  env: Record<string, string | undefined>,
  probes: DataDirProbes = realProbes
): ResolvedDataDir {
  const hasRailwayEnv = isRailwayEnvironment(env);
  const mountPath = env.RAILWAY_VOLUME_MOUNT_PATH?.trim() || null;
  const resolvedMountPath = mountPath ? path.resolve(mountPath) : null;

  if (hasRailwayEnv) {
    // STRICT /data targeting. An explicit DB_DIR / DATA_DIR is only
    // tolerated on Railway when it is exactly /data (redundant, but
    // harmless). Anything else — above all /app/data — is ephemeral
    // container storage and must never be used as the database home.
    // A stale DATA_DIR=/app/data left over from before the volume was
    // re-mounted is the most likely way to silently lose data again, so
    // it is a fatal error, not a warning.
    for (const key of ['DB_DIR', 'DATA_DIR'] as const) {
      const explicit = env[key]?.trim();
      if (!explicit) continue;
      if (path.resolve(explicit) !== RAILWAY_VOLUME_DIR) {
        throw new Error(
          `[DataDir] FATAL: ${key}=${explicit} does not point at the Railway volume (/data). ` +
            'Remove this variable from the Railway service (or set it to exactly /data). ' +
            'Any other path is ephemeral container storage and would be lost on the next deploy.'
        );
      }
    }

    // No mount env var at all: do NOT fall back to a writable /data
    // directory. A plain /data directory in the container is not a
    // volume, and treating it as one is the old bug in a new shape.
    // Railway sets RAILWAY_VOLUME_MOUNT_PATH automatically when a
    // volume is attached — if it is unset, no volume is attached.
    if (!mountPath) {
      throw new Error(
        '[DataDir] FATAL: running on Railway but RAILWAY_VOLUME_MOUNT_PATH is not set. ' +
          'Railway sets it automatically when a volume is attached. ' +
          'Attach a volume to this service in Railway (Service → Data → Add Volume, mount path /data) and redeploy. ' +
          'The app will not use /app/data, ./data, or a temp dir instead.'
      );
    }

    // The volume must be mounted at exactly /data. A volume mounted at
    // /app/data (or anywhere else) is not followed, even if it is a real
    // mount — the user re-mounted the volume at /data, and that is the
    // single source of truth.
    if (resolvedMountPath !== RAILWAY_VOLUME_DIR) {
      throw new Error(
        `[DataDir] FATAL: RAILWAY_VOLUME_MOUNT_PATH=${resolvedMountPath} — the volume must be mounted at /data. ` +
          'Re-mount the volume in Railway with mount path /data and redeploy. ' +
          'The app strictly targets /data and will not follow a volume mounted anywhere else.'
      );
    }

    // Do NOT mkdir here: creating /data would silently build an ephemeral
    // directory in its place and mask a missing volume.
    if (!probes.existsSync(RAILWAY_VOLUME_DIR) || !probes.isWritableDir(RAILWAY_VOLUME_DIR)) {
      throw new Error(
        '[DataDir] FATAL: the Railway volume mount path /data does not exist or is not writable. ' +
          'The volume may not be attached to this service. ' +
          'Attach a volume to this service in Railway (Service → Data → Add Volume, mount path /data) and redeploy.'
      );
    }
    const mountCheck = isMountPoint(RAILWAY_VOLUME_DIR, probes);
    if (mountCheck !== true) {
      throw new Error(
        '[DataDir] FATAL: /data exists but could not be verified as a mounted Railway volume ' +
          (mountCheck === false
            ? '(it is a plain directory inside the container, not a volume).'
            : '(the mount table /proc/mounts could not be read).') +
          ' Attach a volume to this service in Railway (Service → Data → Add Volume, mount path /data) and redeploy.'
      );
    }
    return {
      dir: RAILWAY_VOLUME_DIR,
      source: 'RAILWAY_VOLUME_MOUNT_PATH',
      isRailwayVolume: true,
      isMountPoint: true,
    };
  }

  // Not on Railway: LOCAL ONLY. Everything below is unreachable on
  // Railway (the branch above throws first), so none of it can ever put
  // production data in ./data, /app/data, or a temp dir. Local dev uses
  // ./data; a local /data directory (e.g. a Docker volume mounted there
  // for local testing) is used as-is when present.
  const dbDir = env.DB_DIR?.trim();
  if (dbDir) {
    const resolvedPath = path.resolve(dbDir);
    if (probes.tryEnsureWritableDir(resolvedPath)) {
      return {
        dir: resolvedPath,
        source: 'DB_DIR',
        isRailwayVolume: Boolean(resolvedMountPath && resolvedPath === resolvedMountPath),
        isMountPoint: isMountPoint(resolvedPath, probes),
      };
    }
  }

  const dataDir = env.DATA_DIR?.trim();
  if (dataDir) {
    const resolvedPath = path.resolve(dataDir);
    if (probes.tryEnsureWritableDir(resolvedPath)) {
      return {
        dir: resolvedPath,
        source: 'DATA_DIR',
        isRailwayVolume: Boolean(resolvedMountPath && resolvedPath === resolvedMountPath),
        isMountPoint: isMountPoint(resolvedPath, probes),
      };
    }
  }

  if (resolvedMountPath) {
    const resolvedPath = resolvedMountPath;
    if (probes.tryEnsureWritableDir(resolvedPath)) {
      return {
        dir: resolvedPath,
        source: 'RAILWAY_VOLUME_MOUNT_PATH',
        isRailwayVolume: true,
        isMountPoint: isMountPoint(resolvedPath, probes),
      };
    }
  }

  if (probes.isWritableDir('/data')) {
    return {
      dir: '/data',
      source: 'RAILWAY_DEFAULT_VOLUME',
      // LOCAL ONLY: a /data directory with no Railway env is not a
      // Railway volume — do not claim it is one.
      isRailwayVolume: false,
      isMountPoint: isMountPoint('/data', probes),
    };
  }

  const localDir = path.resolve(process.cwd(), 'data');
  if (probes.tryEnsureWritableDir(localDir)) {
    return {
      dir: localDir,
      source: 'LOCAL_DATA_DIR',
      isRailwayVolume: false,
      isMountPoint: isMountPoint(localDir, probes),
    };
  }

  // LOCAL ONLY last resort (never reached on Railway). A temp dir is
  // acceptable for a local dev run; on Railway this code is unreachable.
  const tmpFallback = path.resolve(os.tmpdir(), 'football-engine-data');
  tryEnsureWritableDir(tmpFallback);
  console.warn(`[DataDir] LOCAL ONLY: falling back to writable temporary directory: ${tmpFallback}`);
  return {
    dir: tmpFallback,
    source: 'TMP_FALLBACK_DIR',
    isRailwayVolume: false,
    isMountPoint: isMountPoint(tmpFallback, probes),
  };
}

function resolvePersistentDataDir(): ResolvedDataDir {
  // On Railway with no volume this throws with an actionable message and
  // the process exits before serving anything — by design. A loud failed
  // deploy is better than a silently ephemeral database.
  return resolveDataDirInternal(process.env, realProbes);
}

const resolved = resolvePersistentDataDir();

export const PERSISTENT_DATA_DIR = resolved.dir;
export const DATA_DIR_SOURCE = resolved.source;

export function isRailwayVolumeMounted(): boolean {
  return resolved.isRailwayVolume;
}

/**
 * Seeding, as it exists in 2026-12: there is deliberately NO file copy here.
 *
 * The old version copied data/football_engine.db, data/auth.db,
 * .load_data_gate.json and .better-auth-secret from the image into an empty
 * volume. That path was dead in production for two independent reasons, and
 * keeping it would be wrong even if it worked:
 *
 * 1. The production (runner) image never contains those files. The Dockerfile
 *    runner stage copies only package.json, node_modules and dist, and
 *    .dockerignore excludes data/*.db, data/.better-auth-secret and
 *    data/.load_data_gate.json — so the builder never even sees them. The
 *    seed candidates (/app/data, /app/data_seed, ./data) were an empty
 *    mkdir -p directory in the runner image.
 * 2. The committed data/*.db files are a live production snapshot (real user
 *    accounts in auth.db, real bets/predictions in football_engine.db).
 *    Copying them into every fresh volume would propagate stale user data
 *    and credentials, not a clean template.
 *
 * A volume with no database therefore starts empty on purpose, and
 * initSqliteSchema() creates a clean, empty database (the "seed"). This
 * function now only ensures the directory exists and logs which of the two
 * cases applies, so the next deploy can be diagnosed from logs alone. It
 * never overwrites, deletes, or replaces an existing database file.
 */
export function seedPersistentVolumeIfNeeded(targetDir: string = PERSISTENT_DATA_DIR): void {
  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const targetDbPath = path.join(targetDir, 'football_engine.db');
    const targetDbStat = fs.existsSync(targetDbPath) ? fs.statSync(targetDbPath) : null;
    if (targetDbStat && targetDbStat.size > 0) {
      console.log(
        `[Storage] Existing database preserved on volume: ${targetDbPath} (${targetDbStat.size} bytes). Seed skipped — nothing was overwritten.`
      );
    } else {
      console.log(
        `[Storage] No database on volume at ${targetDir} yet. A fresh empty database will be created by schema init; no bundled database is copied from the image (none is shipped).`
      );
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
  /** True when the data dir was verified as a real mount point, false when it is a plain directory, null when it could not be checked. */
  isMountPoint: boolean | null;
  footballDbPath: string;
  authDbPath: string;
  dbExists: boolean;
  dbSizeBytes: number;
  browserStorageSupported: boolean;
} {
  const footballDbPath = path.join(PERSISTENT_DATA_DIR, 'football_engine.db');
  let dbExists = false;
  let dbSizeBytes = 0;
  try {
    if (fs.existsSync(footballDbPath)) {
      const st = fs.statSync(footballDbPath);
      dbExists = st.isFile();
      dbSizeBytes = st.size;
    }
  } catch {}
  return {
    dataDir: PERSISTENT_DATA_DIR,
    source: DATA_DIR_SOURCE,
    isRailwayVolume: resolved.isRailwayVolume,
    railwayVolumeMountPath: process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim() || null,
    isMountPoint: resolved.isMountPoint,
    footballDbPath,
    authDbPath: path.join(PERSISTENT_DATA_DIR, 'auth.db'),
    dbExists,
    dbSizeBytes,
    browserStorageSupported: true,
  };
}

/**
 * One-line startup summary, so a deploy can be diagnosed from logs alone.
 * Call it at boot (server.ts does). Example:
 * [Storage] dir=/data source=RAILWAY_VOLUME_MOUNT_PATH volume=true mountPoint=true db=/data/football_engine.db exists=true size=634880B
 */
export function logPersistentStorageSummary(): void {
  const info = getPersistentStorageInfo();
  const authExists = fs.existsSync(info.authDbPath);
  console.log(
    `[Storage] dir=${info.dataDir} source=${info.source} volume=${info.isRailwayVolume} ` +
      `mountPoint=${String(info.isMountPoint)} db=${info.footballDbPath} exists=${info.dbExists} ` +
      `size=${info.dbSizeBytes}B authDbExists=${authExists}`
  );
  if (info.isRailwayVolume && (info.dataDir !== RAILWAY_VOLUME_DIR || info.isMountPoint !== true)) {
    console.error(
      `[Storage] ERROR: Railway data directory is not the verified /data volume (dir=${info.dataDir}, mountPoint=${String(info.isMountPoint)}). ` +
        'Persistent data is not safe — the resolver should have refused to start. Do not deploy like this.'
    );
  }
  if (info.isRailwayVolume && info.isMountPoint === null) {
    console.warn('[Storage] WARNING: could not verify the volume mount from /proc/mounts; proceeding on the Railway-provided mount path.');
  }
}

export interface VolumeHealthProbe {
  dataDir: string;
  source: PersistentDataDirSource;
  isRailwayVolume: boolean;
  /** True when the data dir was verified as a real mount point, false when it is a plain directory, null when it could not be checked. */
  isMountPoint: boolean | null;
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
    isMountPoint: resolved.isMountPoint,
    mounted,
    writable,
    // On Railway, "ready" means exactly one thing: the verified /data
    // volume mount. A plain directory that merely exists is NOT ready —
    // that was the old bug (a mkdir'd /app/data always "existed" and was
    // writable, so health reported ready while the database was
    // ephemeral). A mount check that is not true fails readiness.
    ready:
      mounted &&
      writable &&
      resolved.isMountPoint === true &&
      (!resolved.isRailwayVolume || PERSISTENT_DATA_DIR === RAILWAY_VOLUME_DIR),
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

