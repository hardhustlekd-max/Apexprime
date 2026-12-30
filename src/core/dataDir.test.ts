import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDataDirInternal, type DataDirProbes } from './dataDir.js';

/**
 * Regression tests for the "database lost on every Railway deploy" bug:
 * the old resolver silently fell back to ephemeral ./data (/app/data) when
 * no volume was mounted, while health reported the volume as ready.
 *
 * STRICT /data RULE (this update): on Railway the data dir is ONLY the
 * volume mounted at exactly /data (RAILWAY_VOLUME_MOUNT_PATH === '/data',
 * verified as a real mount point). No fallback to /app/data, ./data, a
 * temp dir, a volume mounted anywhere else, or a plain writable /data
 * directory that is not a mount. Local (non-Railway) behaviour is the
 * only place a fallback exists.
 */

function probesFor(dirs: Record<string, 'writable' | 'exists' | 'missing'>, mounts: string[] = []): DataDirProbes {
  const norm = (p: string) => p;
  return {
    isWritableDir: (d) => dirs[norm(d)] === 'writable',
    tryEnsureWritableDir: (d) => dirs[norm(d)] === 'writable' || dirs[norm(d)] === 'exists',
    existsSync: (p) => dirs[norm(p)] === 'writable' || dirs[norm(p)] === 'exists',
    readProcMounts: () => mounts.map((m) => `overlay ${m} overlay rw 0 0`).join('\n'),
  };
}

const railwayEnv = {
  RAILWAY_ENVIRONMENT: 'production',
  RAILWAY_SERVICE_ID: 'svc_1',
  RAILWAY_PROJECT_ID: 'proj_1',
};

test('Railway: uses RAILWAY_VOLUME_MOUNT_PATH when it is a real mount', () => {
  const r = resolveDataDirInternal(
    { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/data' },
    probesFor({ '/data': 'writable' }, ['/data'])
  );
  assert.equal(r.dir, '/data');
  assert.equal(r.source, 'RAILWAY_VOLUME_MOUNT_PATH');
  assert.equal(r.isRailwayVolume, true);
  assert.equal(r.isMountPoint, true);
});

test('Railway: throws when the mount env var is unset, even if a plain /data directory is writable', () => {
  assert.throws(
    () => resolveDataDirInternal(railwayEnv, probesFor({ '/data': 'writable' }, ['/data'])),
    /RAILWAY_VOLUME_MOUNT_PATH is not set/i
  );
});

test('Railway: throws when the volume is mounted at /app/data instead of /data', () => {
  assert.throws(
    () =>
      resolveDataDirInternal(
        { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/app/data' },
        probesFor({ '/app/data': 'writable' }, ['/app/data'])
      ),
    /must be mounted at \/data/i
  );
});

test('Railway: throws when /data cannot be verified as a mount (mount table unreadable)', () => {
  const probes = probesFor({ '/data': 'writable' }, ['/data']);
  probes.readProcMounts = () => null;
  assert.throws(
    () =>
      resolveDataDirInternal(
        { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/data' },
        probes
      ),
    /could not be verified as a mounted Railway volume/i
  );
});

test('Railway: throws instead of silently using ephemeral /app/data when no volume is mounted', () => {
  assert.throws(
    () => resolveDataDirInternal(railwayEnv, probesFor({}, [])),
    /RAILWAY_VOLUME_MOUNT_PATH is not set/i
  );
});

test('Railway: DATA_DIR pointing off the volume throws, even if the directory is writable', () => {
  assert.throws(
    () =>
      resolveDataDirInternal(
        { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/data', DATA_DIR: '/app/data' },
        probesFor({ '/data': 'writable', '/app/data': 'writable' }, ['/data'])
      ),
    /does not point at the Railway volume/i
  );
});

test('Railway: a mount-path value that is not actually mounted throws', () => {
  assert.throws(
    () =>
      resolveDataDirInternal(
        { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/data' },
        probesFor({ '/data': 'writable' }, [])
      ),
    /could not be verified as a mounted Railway volume/i
  );
});

test('Railway: DATA_DIR equal to /data is honoured (redundant, but still /data)', () => {
  const r = resolveDataDirInternal(
    { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/data', DATA_DIR: '/data' },
    probesFor({ '/data': 'writable' }, ['/data'])
  );
  assert.equal(r.dir, '/data');
  assert.equal(r.isRailwayVolume, true);
});

test('Railway: DB_DIR equal to /data is honoured (redundant, but still /data)', () => {
  const r = resolveDataDirInternal(
    { ...railwayEnv, RAILWAY_VOLUME_MOUNT_PATH: '/data', DB_DIR: '/data' },
    probesFor({ '/data': 'writable' }, ['/data'])
  );
  assert.equal(r.dir, '/data');
  assert.equal(r.isRailwayVolume, true);
});

test('Railway: a lone RAILWAY_VOLUME_MOUNT_PATH=/data (no other Railway env) is still strict Railway', () => {
  const r = resolveDataDirInternal(
    { RAILWAY_VOLUME_MOUNT_PATH: '/data' },
    probesFor({ '/data': 'writable' }, ['/data'])
  );
  assert.equal(r.dir, '/data');
  assert.equal(r.isRailwayVolume, true);
  assert.equal(r.isMountPoint, true);
});

test('Local: no Railway env still falls back to ./data and is not a volume', () => {
  const cwd = process.cwd();
  const r = resolveDataDirInternal(
    {},
    probesFor({ [`${cwd}/data`]: 'writable' }, [])
  );
  assert.equal(r.source, 'LOCAL_DATA_DIR');
  assert.equal(r.isRailwayVolume, false);
});

test('Local: a writable /data directory with no Railway env is used as local /data only', () => {
  const r = resolveDataDirInternal({}, probesFor({ '/data': 'writable' }, ['/data']));
  assert.equal(r.dir, '/data');
  assert.equal(r.source, 'RAILWAY_DEFAULT_VOLUME');
  assert.equal(r.isRailwayVolume, false);
});

test('Local: explicit DATA_DIR is honoured and is not claimed as a volume', () => {
  const r = resolveDataDirInternal({ DATA_DIR: '/tmp/apex-data' }, probesFor({ '/tmp/apex-data': 'writable' }, []));
  assert.equal(r.dir, '/tmp/apex-data');
  assert.equal(r.source, 'DATA_DIR');
  assert.equal(r.isRailwayVolume, false);
});
