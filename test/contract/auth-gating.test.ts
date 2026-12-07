import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';

import { buildApp } from '../../src/app.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type { RefreshStore } from '../../src/refresh/store.ts';

function config(): AppConfig {
  return {
    port: 3000,
    host: '0.0.0.0',
    logLevel: 'error',
    logEnv: 'test',
    appVersion: 'test',
    staleAfterHours: 48,
    databaseUrl: 'postgresql://app@127.0.0.1:5432/supermarket_api_test',
    serviceDatabaseUrl: 'postgresql://app@127.0.0.1:5432/supermarket_api_test_service',
    redisUrl: 'redis://localhost:6379',
    apiKeyPepper: 'test-pepper-32-characters-minimum-length',
    githubRepository: '',
    githubWorkflowId: '',
    githubRef: '',
    githubToken: '',
    dbQueryTimeoutMs: 15_000,
    requestTimeoutMs: 30_000,
    searchRateLimitPerMinute: 60,
    refreshRateLimitPerMinute: 5,
    dbConcurrency: 2,
  };
}

function fakeServicePool(): pg.Pool {
  const client = {
    async query(sql: string) {
      if (sql.replace(/\s+/g, ' ').includes('FROM tiers')) {
        return {
          rows: [{
            id: 'free',
            name: 'Free',
            daily_search_cap: 100,
            monthly_search_cap: null,
            credit_per_search: 1,
            credit_per_batch_query: 1,
            created_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    async connect() { return client; },
    async query(sql: string) { return client.query(sql); },
  } as unknown as pg.Pool;
}

const catalog: CatalogStore = {
  async withSnapshot(fn) {
    return fn({
      async findBySku() { return []; },
      async findNameCandidates() { return []; },
    });
  },
};

const refreshStore: RefreshStore = {
  async admit() {
    return { runId: '00000000-0000-4000-8000-000000000001' };
  },
  async recordDispatch() {},
  async getRun() { return null; },
  async listChains() { return []; },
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
    { method: 'POST', url: '/v1/search/batch?country=IL', payload: { queries: [] } },
    { method: 'GET', url: '/v1/chains' },
    { method: 'POST', url: '/v1/refreshes', payload: {} },
    { method: 'GET', url: '/v1/refreshes/00000000-0000-4000-8000-000000000001' },
  ] as const;

  for (const request of gated) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 401, `${request.method} ${request.url} should be gated`);
    assert.equal(response.json<{ error: { code: string } }>().error.code, 'UNAUTHORIZED');
  }

  const health = await app.inject({ method: 'GET', url: '/health/live' });
  assert.equal(health.statusCode, 200);

  const openApi = await app.inject({ method: 'GET', url: '/openapi.json' });
  assert.equal(openApi.statusCode, 200);

  const signup = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: {} });
  assert.equal(signup.statusCode, 400);

  const tiers = await app.inject({ method: 'GET', url: '/v1/billing/tiers' });
  assert.equal(tiers.statusCode, 200);

  await app.close();
});
