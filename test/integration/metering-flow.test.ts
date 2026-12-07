import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import pg from 'pg';

import { buildApp } from '../../src/app.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import type { RedisInstance } from '../../src/db/redis.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const PASSWORD = 'password123';
const TIER_ID = `integration_metering_${process.pid}`;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let app: FastifyInstance;
let servicePool: pg.Pool;
let redis: CountingRedis;

interface CountingRedis extends RedisInstance {
  values: Map<string, number>;
  ttls: Map<string, number>;
}

function createCountingRedis(): CountingRedis {
  const values = new Map<string, number>();
  const ttls = new Map<string, number>();
  type Command = { cmd: 'incr' | 'get' | 'expire'; key: string; seconds?: number };
  type Result = [null, number | string | null];

  function createPipeline() {
    const commands: Command[] = [];
    const pipeline = {
      incr(key: string) {
        commands.push({ cmd: 'incr', key });
        return pipeline;
      },
      get(key: string) {
        commands.push({ cmd: 'get', key });
        return pipeline;
      },
      expire(key: string, seconds: number) {
        commands.push({ cmd: 'expire', key, seconds });
        return pipeline;
      },
      async exec(): Promise<Result[]> {
        const results: Result[] = [];
        for (const command of commands) {
          if (command.cmd === 'incr') {
            const next = (values.get(command.key) ?? 0) + 1;
            values.set(command.key, next);
            results.push([null, next]);
          } else if (command.cmd === 'get') {
            results.push([null, values.get(command.key) ?? null]);
          } else {
            ttls.set(command.key, command.seconds ?? 0);
            results.push([null, 1]);
          }
        }
        commands.length = 0;
        return results;
      },
    };
    return pipeline;
  }

  return {
    values,
    ttls,
    pipeline: createPipeline,
    async incr(key: string) {
      const next = (values.get(key) ?? 0) + 1;
      values.set(key, next);
      return next;
    },
    async get(key: string) { return values.get(key) ?? null; },
    async set(key: string, value: string) {
      values.set(key, Number(value));
      return 'OK';
    },
    async expire(key: string, seconds: number) {
      ttls.set(key, seconds);
      return 1;
    },
    async del(key: string) {
      values.delete(key);
      ttls.delete(key);
      return 1;
    },
    async quit() { return 'OK'; },
    on() { return this; },
    options: { lazyConnect: true, retryStrategy: () => null },
  } as unknown as CountingRedis;
}

const catalog: CatalogStore = {
  async withSnapshot(fn) {
    return fn({
      async findBySku() { return []; },
      async findNameCandidates() { return []; },
    });
  },
};

before(async () => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-32-characters-minimum';
  process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

  const catalogUrl = await localTestDatabase();
  const serviceUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_service'
  );

  const adminPool = new pg.Pool({
    connectionString: catalogUrl.replace('/supermarket_api_test', '/postgres'),
    max: 1,
  });
  try {
    await adminPool.query('CREATE DATABASE supermarket_api_test_service');
  } catch {
    // The database may already exist from an earlier run.
  } finally {
    await adminPool.end();
  }

  const schemaPool = new pg.Pool({ connectionString: serviceUrl, max: 1 });
  try {
    await schemaPool.query(readFileSync(
      path.join(__dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
      'utf-8'
    ));
  } finally {
    await schemaPool.end();
  }

  servicePool = createServicePool(serviceUrl, 15_000);
  await servicePool.query(
    `INSERT INTO tiers (id, name, daily_search_cap, monthly_search_cap, credit_per_search, credit_per_batch_query)
     VALUES ($1, $2, 2, NULL, 3, 2)
     ON CONFLICT (id) DO UPDATE SET
       daily_search_cap = EXCLUDED.daily_search_cap,
       monthly_search_cap = EXCLUDED.monthly_search_cap,
       credit_per_search = EXCLUDED.credit_per_search,
       credit_per_batch_query = EXCLUDED.credit_per_batch_query`,
    [TIER_ID, 'Integration metering']
  );

  redis = createCountingRedis();
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const config: AppConfig = {
    port: 3000,
    host: '0.0.0.0',
    logLevel: 'error',
    logEnv: 'test',
    appVersion: 'test',
    staleAfterHours: 48,
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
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

  app = buildApp({
    config,
    logger,
    catalog,
    searchConfig: testSearchConfig,
    servicePool,
    redis,
    metering: { servicePool, redis, logger },
  });
});

after(async () => {
  await app.close();
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('signup → login → key → top-up → capped searches settle credits and ledger entries', async () => {
  const email = `metering-flow-${process.pid}@example.com`;

  const signup = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    payload: { email, password: PASSWORD },
  });
  assert.equal(signup.statusCode, 201);
  const userId = signup.json<{ user: { id: string } }>().user.id;

  const login = await app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    payload: { email, password: PASSWORD },
  });
  assert.equal(login.statusCode, 200);
  const token = login.json<{ token: string }>().token;

  const keyResponse = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: { authorization: `Bearer ${token}` },
    payload: { key_type: 'live' },
  });
  assert.equal(keyResponse.statusCode, 201);
  const apiKey = keyResponse.json<{ plaintext: string }>().plaintext;
  const headers = { authorization: `Bearer ${apiKey}` };

  await servicePool.query('UPDATE users SET tier_id = $1, updated_at = now() WHERE id = $2', [TIER_ID, userId]);

  const topUp = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers,
    payload: { pack_id: 'pack_10usd' },
  });
  assert.equal(topUp.statusCode, 200);
  assert.equal(topUp.json<{ new_balance: number }>().new_balance, 10_000);

  const url = '/v1/search?country=IL&queryType=name&q=milk';
  const first = await app.inject({ method: 'GET', url, headers });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['x-credits-remaining'], '9997');
  assert.equal(first.headers['x-tier-cap-remaining'], '1');
  assert.match(String(first.headers['x-tier-reset-at']), /^\d{4}-\d{2}-\d{2}T/);

  const second = await app.inject({ method: 'GET', url, headers });
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers['x-credits-remaining'], '9994');
  assert.equal(second.headers['x-tier-cap-remaining'], '0');

  const denied = await app.inject({ method: 'GET', url, headers });
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.json<{ error: { code: string } }>().error.code, 'TIER_CAP_EXCEEDED');
  assert.equal(denied.headers['x-tier-cap-remaining'], '0');
  assert.ok(Number(denied.headers['retry-after']) > 0);

  const balance = await servicePool.query<{ balance: string }>(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId]
  );
  assert.equal(Number(balance.rows[0]!.balance), 9994);

  const transactions = await servicePool.query<{
    amount: string;
    reason: string;
    reference_id: string | null;
  }>(
    `SELECT amount, reason, reference_id FROM credit_transactions
     WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
    [userId]
  );
  assert.equal(transactions.rows.length, 3);
  assert.equal(Number(transactions.rows[0]!.amount), 10_000);
  assert.equal(transactions.rows[0]!.reason, 'topup');

  const apiCalls = transactions.rows.filter((row) => row.reason === 'api_call');
  assert.equal(apiCalls.length, 2);
  assert.deepEqual(apiCalls.map((row) => Number(row.amount)), [-3, -3]);
  assert.deepEqual(apiCalls.map((row) => row.reference_id), [
    first.headers['x-request-id'],
    second.headers['x-request-id'],
  ]);

  const keyRow = await servicePool.query<{ id: string }>(
    'SELECT id FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [userId]
  );
  const dailyKey = `metering:daily:${keyRow.rows[0]!.id}:${new Date().toISOString().slice(0, 10)}`;
  assert.equal(redis.values.get(dailyKey), 3);
  const ttl = redis.ttls.get(dailyKey);
  assert.ok(ttl !== undefined && ttl > 0 && ttl <= 86_400);
});
