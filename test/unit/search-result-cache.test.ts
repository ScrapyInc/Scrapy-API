import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSearchResultCache,
  type SearchCacheRedis,
} from '../../src/search/result-cache.ts';

const ITEMS = [
  {
    score: 9500,
    chainId: 'shufersal',
    itemCode: '1',
    itemName: 'oat milk',
    extraField: 'kept',
  },
];

function memoryRedis(
  store = new Map<string, { value: string; expiresAt: number }>(),
): SearchCacheRedis & {
  store: Map<string, { value: string; expiresAt: number }>;
  writes: Array<{ key: string; ttl: number; mode: string }>;
} {
  const writes: Array<{ key: string; ttl: number; mode: string }> = [];
  return {
    store,
    writes,
    get(key) {
      const entry = store.get(key);
      if (!entry) return Promise.resolve(null);
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return Promise.resolve(null);
      }
      return Promise.resolve(entry.value);
    },
    set(key, value, expiryMode, ttlSeconds, setMode) {
      writes.push({ key, ttl: ttlSeconds, mode: `${expiryMode}:${setMode}` });
      if (store.has(key)) {
        return Promise.resolve(null);
      }
      store.set(key, {
        value,
        expiresAt: Date.now() + ttlSeconds * 1000,
      });
      return Promise.resolve('OK');
    },
  };
}

test('valid results including empty arrays round-trip with dynamic fields', async () => {
  const redis = memoryRedis();
  const cache = createSearchResultCache(redis);
  assert.deepEqual(await cache.read('missing'), { kind: 'miss' });

  await cache.write('empty', []);
  assert.deepEqual(await cache.read('empty'), { kind: 'hit', items: [] });

  await cache.write('items', ITEMS);
  assert.deepEqual(await cache.read('items'), { kind: 'hit', items: ITEMS });
  const firstWrite = redis.writes[0];
  assert.ok(firstWrite);
  assert.equal(firstWrite.ttl, 3600);
  assert.equal(firstWrite.mode, 'EX:NX');
});

test('malformed payloads, Redis errors, and timeouts are bypasses', async () => {
  const redis = memoryRedis();
  redis.store.set('bad', { value: '{', expiresAt: Date.now() + 60_000 });
  redis.store.set('shape', {
    value: JSON.stringify([{ itemCode: '1' }]),
    expiresAt: Date.now() + 60_000,
  });
  const cache = createSearchResultCache(redis);
  assert.deepEqual(await cache.read('bad'), { kind: 'bypass' });
  assert.deepEqual(await cache.read('shape'), { kind: 'bypass' });

  const failing = createSearchResultCache({
    get: () => Promise.reject(new Error('redis down')),
    set: () => Promise.reject(new Error('redis down')),
  });
  assert.deepEqual(await failing.read('any'), { kind: 'bypass' });
  assert.equal(await failing.write('any', ITEMS), false);

  const hanging = createSearchResultCache(
    {
      get: () => new Promise(() => undefined),
      set: () => new Promise(() => undefined),
    },
    { timeoutMs: 20 },
  );
  assert.deepEqual(await hanging.read('any'), { kind: 'bypass' });
  assert.equal(await hanging.write('any', ITEMS), false);
});

test('a concurrent write cannot replace an existing entry', async () => {
  const redis = memoryRedis();
  const cache = createSearchResultCache(redis);
  await cache.write('key', ITEMS);
  await cache.write('key', []);
  assert.deepEqual(await cache.read('key'), { kind: 'hit', items: ITEMS });
});
