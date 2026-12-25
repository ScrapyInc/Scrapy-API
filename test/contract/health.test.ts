import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import type { ServiceStore } from '../../src/db/service/types.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { readJsonObject } from '../helpers/assert.ts';
import {
  createStubRedis,
  createStubServiceReader,
  createStubServiceStore,
} from '../helpers/store-stubs.ts';

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return createTestConfig(overrides);
}

function createMockCatalogStore(healthy = true): CatalogStore {
  return {
    withSnapshot(fn) {
      if (!healthy) return Promise.reject(new Error('Database unavailable'));
      return fn({
        findBySku: () => Promise.resolve([]),
        findNameCandidates: () => Promise.resolve([]),
      });
    },
  };
}

function createMockServiceStore(healthy = true): ServiceStore {
  return createStubServiceStore({
    withSnapshot(fn) {
      if (!healthy) {
        return Promise.reject(new Error('Service database unavailable'));
      }
      return fn(createStubServiceReader());
    },
  });
}

function createMockRedis(healthy = true) {
  return {
    ...createStubRedis(),
    ping: () =>
      healthy
        ? Promise.resolve('PONG')
        : Promise.reject(new Error('Redis unavailable')),
  };
}

async function checkDependencies(
  catalog: CatalogStore,
  serviceStore: ServiceStore,
  redis: { ping(): Promise<string> },
): Promise<boolean> {
  try {
    await catalog.withSnapshot(() => Promise.resolve());
  } catch {
    return false;
  }
  try {
    await serviceStore.withSnapshot(() => Promise.resolve());
  } catch {
    return false;
  }
  try {
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
}

test('GET /health/ready returns 200 when all dependencies are healthy', async () => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const app = buildApp({
    config: testConfig(),
    logger,
    readyCheck: () => Promise.resolve(true),
  });

  const response = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJsonObject(response), { status: 'ok' });
  await app.close();
});

test('GET /health/ready returns 503 when readyCheck fails', async () => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const app = buildApp({
    config: testConfig(),
    logger,
    readyCheck: () => Promise.resolve(false),
  });

  const response = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '5');
  await app.close();
});

test('GET /health/ready returns 503 with Retry-After when catalog DB is unhealthy', async () => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const catalog = createMockCatalogStore(false);
  const serviceStore = createMockServiceStore(true);
  const redis = createMockRedis(true);

  const app = buildApp({
    config: testConfig(),
    logger,
    catalog,
    searchConfig: testSearchConfig,
    serviceStore,
    redis,
    readyCheck: () => checkDependencies(catalog, serviceStore, redis),
  });

  const response = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '5');
  await app.close();
});

test('GET /health/ready returns 503 with Retry-After when service DB is unhealthy', async () => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const catalog = createMockCatalogStore(true);
  const serviceStore = createMockServiceStore(false);
  const redis = createMockRedis(true);

  const app = buildApp({
    config: testConfig(),
    logger,
    catalog,
    searchConfig: testSearchConfig,
    serviceStore,
    redis,
    readyCheck: () => checkDependencies(catalog, serviceStore, redis),
  });

  const response = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '5');
  await app.close();
});

test('GET /health/ready returns 503 with Retry-After when Redis is unhealthy', async () => {
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const catalog = createMockCatalogStore(true);
  const serviceStore = createMockServiceStore(true);
  const redis = createMockRedis(false);

  const app = buildApp({
    config: testConfig(),
    logger,
    catalog,
    searchConfig: testSearchConfig,
    serviceStore,
    redis,
    readyCheck: () => checkDependencies(catalog, serviceStore, redis),
  });

  const response = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '5');
  await app.close();
});
