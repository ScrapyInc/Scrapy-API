import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';

import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type { RefreshStore } from '../../src/refresh/store.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';

function config(): AppConfig {
  return createTestConfig();
}

function fakeServicePool(): pg.Pool {
  const client = {
    async query(sql: string) {
      if (sql.replace(/\s+/g, ' ').includes('FROM tiers')) {
        return {
          rows: [
            {
              id: 'free',
              name: 'Free',
              daily_search_cap: 100,
              monthly_search_cap: null,
              credit_per_search: 1,
              created_at: new Date(),
            },
          ],
        };
      }
      return { rows: [] };
    },
    release() {
      return undefined;
    },
  };
  return {
    async connect() {
      return client;
    },
    async query(sql: string) {
      return client.query(sql);
    },
  } as unknown as pg.Pool;
}

const catalog: CatalogStore = {
  async withSnapshot(fn) {
    return fn({
      async findBySku() {
        return [];
      },
      async findNameCandidates() {
        return [];
      },
    });
  },
};

const refreshStore: RefreshStore = {
  async admit() {
    return { runId: '00000000-0000-4000-8000-000000000001' };
  },
  recordDispatch() {
    return Promise.resolve();
  },
  async getRun() {
    return null;
  },
  async listChains() {
    return [];
  },
};

test('gated endpoints require an API key while public endpoints stay open', async () => {
  const app = buildApp({
    config: config(),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    servicePool: fakeServicePool(),
    catalog,
    searchConfig: testSearchConfig,
    refresh: { store: refreshStore },
  });

  const gated = [
    { method: 'GET', url: '/v1/search?country=IL&queryType=name&q=milk' },
    { method: 'GET', url: '/v1/chains' },
    { method: 'POST', url: '/v1/refreshes', payload: {} },
    {
      method: 'GET',
      url: '/v1/refreshes/00000000-0000-4000-8000-000000000001',
    },
  ] as const;

  for (const request of gated) {
    const response = await app.inject(request);
    assert.equal(
      response.statusCode,
      401,
      `${request.method} ${request.url} should be gated`,
    );
    assert.equal(
      response.json<{ error: { code: string } }>().error.code,
      'UNAUTHORIZED',
    );
  }

  const health = await app.inject({ method: 'GET', url: '/health/live' });
  assert.equal(health.statusCode, 200);

  const openApi = await app.inject({ method: 'GET', url: '/openapi.json' });
  assert.equal(openApi.statusCode, 200);

  // Key routes are mounted only with a service store. This app has none,
  // so they 404 here; session behavior is covered in auth/keys.test.ts.
  const removed = [
    { method: 'POST', url: '/v1/auth/signup' },
    { method: 'POST', url: '/v1/auth/login' },
    { method: 'POST', url: '/v1/auth/refresh' },
    { method: 'POST', url: '/v1/auth/keys' },
    { method: 'GET', url: '/v1/auth/keys' },
    { method: 'POST', url: '/v1/auth/keys/abc/revoke' },
    { method: 'POST', url: '/v1/auth/keys/abc/rotate' },
  ] as const;
  for (const request of removed) {
    const response = await app.inject(request);
    assert.equal(
      response.statusCode,
      404,
      `${request.method} ${request.url} is removed`,
    );
    assert.equal(
      response.json<{ error: { code: string } }>().error.code,
      'NOT_FOUND',
    );
  }

  const tiers = await app.inject({ method: 'GET', url: '/v1/billing/tiers' });
  assert.equal(tiers.statusCode, 200);

  await app.close();
});
