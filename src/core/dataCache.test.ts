import test from 'node:test';
import assert from 'node:assert/strict';
import { getCacheStatus, formatUpdatedAgo, CACHE_POLICIES } from './clientCache.js';
import { statusOf } from './dataCache.js';

test('getCacheStatus: fresh within freshMs, stale within staleMs, expired after', () => {
  const now = Date.now();
  const policy = CACHE_POLICIES.fixtures; // fresh 5 min, stale 10 min
  assert.equal(getCacheStatus({ data: {}, timestamp: now - 60_000 }, 'fixtures'), 'fresh');
  assert.equal(getCacheStatus({ data: {}, timestamp: now - policy.freshMs - 1000 }, 'fixtures'), 'stale');
  assert.equal(getCacheStatus({ data: {}, timestamp: now - policy.staleMs - 1000 }, 'fixtures'), 'expired');
  assert.equal(getCacheStatus(null, 'fixtures'), 'expired');
  assert.equal(getCacheStatus({ data: {}, timestamp: now, stale: true }, 'fixtures'), 'stale');
});

test('statusOf: reports data, status and age', () => {
  const now = Date.now();
  const result = statusOf({ data: { a: 1 }, timestamp: now - 30_000 }, 'standings');
  assert.equal(result.status, 'fresh');
  assert.deepEqual(result.data, { a: 1 });
  assert.ok(result.ageMs >= 30_000 && result.ageMs < 60_000);
  assert.equal(result.updatedAt, now - 30_000);
});

test('formatUpdatedAgo: human relative time', () => {
  const now = Date.now();
  assert.equal(formatUpdatedAgo(null), 'never');
  assert.equal(formatUpdatedAgo(now - 5_000), 'just now');
  assert.equal(formatUpdatedAgo(now - 45_000), '45s ago');
  assert.equal(formatUpdatedAgo(now - 3 * 60_000), '3m ago');
  assert.equal(formatUpdatedAgo(now - 2 * 60 * 60_000), '2h ago');
});
