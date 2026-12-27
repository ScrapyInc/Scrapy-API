import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

import {
  createSearchCacheRedisClient,
  validateRedisConnection,
} from '../../src/db/redis.ts';
import { createSearchResultCache } from '../../src/search/result-cache.ts';

const redis = createSearchCacheRedisClient(
  process.env.REDIS_URL ?? 'redis://localhost:6379',
);
const keys: string[] = [];

before(async () => {
  const ok = await validateRedisConnection(redis);
  if (!ok) {
    throw new Error('Redis unavailable for search cache integration tests');
  }
});

after(async () => {
  if (keys.length > 0) {
    await redis.del(...keys);
  }
  await redis.quit();
});

function cacheKey(): string {
  const key = `scrapy:search:v1:test:${randomUUID()}`;
  keys.push(key);
  return key;
}

test('a cache write carries a one-hour expiry that reads and concurrent writes do not renew', async () => {
  const cache = createSearchResultCache(redis);
  const key = cacheKey();
  const items = [{ score: 9500, itemCode: '1' }];

  assert.equal(await cache.write(key, items), true);
  const ttlAfterWrite = await redis.ttl(key);
  assert.ok(ttlAfterWrite > 3500 && ttlAfterWrite <= 3600);

  assert.deepEqual(await cache.read(key), { kind: 'hit', items });
  const ttlAfterRead = await redis.ttl(key);
  assert.ok(ttlAfterRead <= ttlAfterWrite);

  assert.equal(await cache.write(key, []), true);
  assert.deepEqual(await cache.read(key), { kind: 'hit', items });
  const ttlAfterConcurrentWrite = await redis.ttl(key);
  assert.ok(ttlAfterConcurrentWrite <= ttlAfterWrite);
});

test('an expired entry misses and can be populated again', async () => {
  const cache = createSearchResultCache(redis, { ttlSeconds: 1 });
  const key = cacheKey();
  const items = [{ score: 10000, itemCode: 'sku' }];

  assert.equal(await cache.write(key, items), true);
  await new Promise((resolve) => {
    setTimeout(resolve, 1_100);
  });
  assert.deepEqual(await cache.read(key), { kind: 'miss' });
  assert.equal(await cache.write(key, items), true);
  assert.deepEqual(await cache.read(key), { kind: 'hit', items });
});
