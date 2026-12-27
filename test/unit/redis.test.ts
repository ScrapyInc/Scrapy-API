import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createRedisClient,
  createSearchCacheRedisClient,
  validateRedisConnection,
} from '../../src/db/redis.ts';

test('createRedisClient returns a Redis instance', async () => {
  const client = createRedisClient('redis://localhost:6379');
  assert.ok(client);
  assert.equal(typeof client.ping, 'function');
  assert.equal(typeof client.quit, 'function');
  assert.equal(typeof client.on, 'function');
  await client.quit();
});

test('createRedisClient configures retry strategy', async () => {
  const client = createRedisClient('redis://localhost:6379');
  assert.ok(client.options.retryStrategy);
  await client.quit();
});

test('createRedisClient configures lazyConnect', async () => {
  const client = createRedisClient('redis://localhost:6379');
  assert.equal(client.options.lazyConnect, true);
  await client.quit();
});

test('createSearchCacheRedisClient limits retries independently of metering', () => {
  const client = createSearchCacheRedisClient('redis://localhost:6379');
  assert.equal(client.options.maxRetriesPerRequest, 1);
  assert.equal(client.options.lazyConnect, true);
  assert.equal(client.options.enableOfflineQueue, false);
  assert.equal(client.options.retryStrategy?.(100), 3000);
  client.disconnect();
});

test('validateRedisConnection returns true for successful ping', async () => {
  const result = await validateRedisConnection({
    ping: () => Promise.resolve('PONG'),
  });
  assert.equal(result, true);
});

test('validateRedisConnection returns false for failed ping', async () => {
  const result = await validateRedisConnection({
    ping: () => Promise.reject(new Error('Connection refused')),
  });
  assert.equal(result, false);
});

test('validateRedisConnection returns false for non-PONG response', async () => {
  const result = await validateRedisConnection({
    ping: () => Promise.resolve('ERROR'),
  });
  assert.equal(result, false);
});
