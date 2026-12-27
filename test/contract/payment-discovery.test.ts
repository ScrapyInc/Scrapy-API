import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../../src/app.ts';
import { generateApiKey } from '../../src/auth/api-keys.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogReader, CatalogStore } from '../../src/db/catalog.ts';
import type { SqlPool } from '../../src/db/rows.ts';
import type { MeteringDeps } from '../../src/http/metering-middleware.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { readError } from '../helpers/assert.ts';
import {
  createStubRedis,
  createStubSqlPool,
  type TestAppRedis,
} from '../helpers/store-stubs.ts';
import { createTestConfig } from './billing/helpers.ts';

process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';
const testApiKey = generateApiKey('test');

function config(sandbox: boolean): AppConfig {
  const base = createTestConfig();
  if (!sandbox) return base;
  return {
    ...base,
    sandboxPayments: {
      enabled: true,
      serviceDatabaseUrl: 'postgresql://app@127.0.0.1:5432/sandbox_db',
    },
  };
}

function testLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

function fakeServicePool(): SqlPool {
  const now = new Date().toISOString();
  const client = {
    query: (sql: string) => {
      if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (sql.includes('FROM api_keys')) {
        return Promise.resolve({
          rowCount: 1,
          rows: [
            {
              id: 'key-1',
              user_id: 'user-1',
              key_id: testApiKey.keyId,
              key_type: 'test',
              key_last4: testApiKey.keyLast4,
              key_hash: testApiKey.keyHash,
              is_active: true,
              revoked_at: null,
              expires_at: null,
              created_at: now,
              last_used_at: new Date(now),
              allowed_ips: null,
              allowed_origins: null,
              restriction_mode: 'none',
              user_row_id: 'user-1',
              user_email: 'sandbox@example.com',
              user_tier_id: 'free',
              user_password_hash: 'hash',
              user_security_version: 0,
              user_google_link_revision: 0,
              user_full_name: null,
              user_avatar_url: null,
              user_created_at: now,
              user_updated_at: now,
              tier_row_id: 'free',
              tier_name: 'Free',
              tier_daily_search_cap: 0,
              tier_monthly_search_cap: null,
              tier_credit_per_search: 5,
              tier_monthly_price_cents: 0,
              tier_created_at: now,
              credit_balance: 0,
            },
          ],
        });
      }
      if (sql.includes('FROM users')) {
        return Promise.resolve({
          rowCount: 1,
          rows: [
            {
              id: 'user-1',
              email: 'sandbox@example.com',
              tier_id: 'free',
              password_hash: 'hash',
              security_version: 0,
              google_link_revision: 0,
              full_name: null,
              avatar_url: null,
              created_at: now,
              updated_at: now,
            },
          ],
        });
      }
      if (sql.includes('FROM tiers')) {
        return Promise.resolve({
          rowCount: 1,
          rows: [
            {
              id: 'free',
              name: 'Free',
              daily_search_cap: 0,
              monthly_search_cap: null,
              credit_per_search: 5,
              monthly_price_cents: 0,
              created_at: now,
            },
          ],
        });
      }
      if (sql.includes('FROM credit_balances')) {
        return Promise.resolve({
          rowCount: 1,
          rows: [
            {
              user_id: 'user-1',
              balance: 0,
              updated_at: now,
            },
          ],
        });
      }
      return Promise.reject(new Error(`Unexpected query: ${sql}`));
    },
    release: () => undefined,
  };
  return createStubSqlPool({ connect: () => Promise.resolve(client) });
}

function fakeRedis(): TestAppRedis {
  const values = new Map<string, number>();
  const pipeline = () => {
    const commands: Array<{
      cmd: 'incr' | 'decr' | 'get' | 'expire';
      key: string;
    }> = [];
    const p: ReturnType<TestAppRedis['pipeline']> = {
      incr(key: string) {
        commands.push({ cmd: 'incr', key });
        return p;
      },
      decr(key: string) {
        commands.push({ cmd: 'decr', key });
        return p;
      },
      get(key: string) {
        commands.push({ cmd: 'get', key });
        return p;
      },
      expire(key: string) {
        commands.push({ cmd: 'expire', key });
        return p;
      },
      exec() {
        const results: Array<[null, number | string | null]> = [];
        for (const command of commands) {
          if (command.cmd === 'incr') {
            const next = (values.get(command.key) ?? 0) + 1;
            values.set(command.key, next);
            results.push([null, next]);
          } else if (command.cmd === 'decr') {
            const next = (values.get(command.key) ?? 0) - 1;
            values.set(command.key, next);
            results.push([null, next]);
          } else if (command.cmd === 'get') {
            results.push([null, values.get(command.key) ?? null]);
          } else {
            results.push([null, 1]);
          }
        }
        commands.length = 0;
        return Promise.resolve(results);
      },
    };
    return p;
  };
  return createStubRedis({ pipeline });
}

function fakeCatalog(): CatalogStore {
  const reader: CatalogReader = {
    findBySku: () => Promise.resolve([]),
    findNameCandidates: () => Promise.resolve([]),
  };
  return {
    withSnapshot<T>(fn: (snapshot: CatalogReader) => Promise<T>): Promise<T> {
      return fn(reader);
    },
  };
}

function buildMeteredApp(appConfig: AppConfig) {
  const logger = testLogger();
  const servicePool = fakeServicePool();
  const metering: MeteringDeps = {
    servicePool,
    redis: fakeRedis(),
    logger,
  };
  const app = buildApp({
    config: appConfig,
    logger,
    servicePool,
    catalog: fakeCatalog(),
    searchConfig: testSearchConfig,
    metering,
  });

  // buildApp attaches auth and metering to the search/refresh routes, so
  // /v1/search is the metered endpoint under test here. Billing routes are
  // neither API-key authenticated nor metered.
  app.get('/v1/billing/probe', () => Promise.resolve({ ok: true }));
  return app;
}

test('sandbox config advertises mock payments on insufficient credits', async () => {
  const app = buildMeteredApp(config(true));
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/search?country=IL&queryType=name&q=test',
      headers: { authorization: `Bearer ${testApiKey.plaintext}` },
    });
    assert.equal(response.statusCode, 429);
    assert.equal(readError(response).error.code, 'INSUFFICIENT_CREDITS');
    assert.equal(response.headers['x-payment-mode'], 'mock');
    assert.equal(response.headers['retry-after'], '0');
  } finally {
    await app.close();
  }
});

test('production config keeps the Stage 3 response without payment discovery', async () => {
  const app = buildMeteredApp(config(false));
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/search?country=IL&queryType=name&q=test',
      headers: { authorization: `Bearer ${testApiKey.plaintext}` },
    });
    assert.equal(response.statusCode, 429);
    assert.equal(readError(response).error.code, 'INSUFFICIENT_CREDITS');
    assert.equal(response.headers['x-payment-mode'], undefined);
    assert.equal(response.headers['retry-after'], '0');
  } finally {
    await app.close();
  }
});

test('billing routes are not metered even when sandbox payments are enabled', async () => {
  const app = buildMeteredApp(config(true));
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/probe',
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['x-credits-remaining'], undefined);
    assert.equal(response.headers['x-payment-mode'], undefined);
  } finally {
    await app.close();
  }
});
