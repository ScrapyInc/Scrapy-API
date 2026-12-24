import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../../src/app.ts';
import { generateApiKey } from '../../src/auth/api-keys.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogStore } from '../../src/db/catalog.ts';
import { createServicePool } from '../../src/db/pool.ts';
import type { RedisInstance } from '../../src/db/redis.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const TIER_ID = `integration_metering_${process.pid}`;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let app: FastifyInstance;
let servicePool: pg.Pool;
let store: PgServiceStore;
let redis: CountingRedis;

interface CountingRedis extends RedisInstance {
  values: Map<string, number>;
  ttls: Map<string, number>;
}

function createCountingRedis(): CountingRedis {
  const values = new Map<string, number>();
  const ttls = new Map<string, number>();
  type Command = {
    cmd: 'incr' | 'decr' | 'get' | 'expire';
    key: string;
    seconds?: number;
  };
  type Result = [null, number | string | null];

  function createPipeline() {
    const commands: Command[] = [];
    const pipeline = {
      incr(key: string) {
        commands.push({ cmd: 'incr', key });
        return pipeline;
      },
      decr(key: string) {
        commands.push({ cmd: 'decr', key });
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
          } else if (command.cmd === 'decr') {
            const next = (values.get(command.key) ?? 0) - 1;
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
    async get(key: string) {
      return values.get(key) ?? null;
    },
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
    async quit() {
      return 'OK';
    },
    on() {
      return this;
    },
    options: { lazyConnect: true, retryStrategy: () => null },
  } as unknown as CountingRedis;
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

before(async () => {
  process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

  const catalogUrl = await localTestDatabase();
  const serviceUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_service',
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
    await schemaPool.query(
      readFileSync(
        path.join(__dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
        'utf-8',
      ),
    );
  } finally {
    await schemaPool.end();
  }

  servicePool = createServicePool(serviceUrl, 15_000);
  await servicePool.query(
    `INSERT INTO tiers (id, name, daily_search_cap, monthly_search_cap, credit_per_search)
     VALUES ($1, $2, 2, NULL, 3)
     ON CONFLICT (id) DO UPDATE SET
       daily_search_cap = EXCLUDED.daily_search_cap,
       monthly_search_cap = EXCLUDED.monthly_search_cap,
       credit_per_search = EXCLUDED.credit_per_search`,
    [TIER_ID, 'Integration metering'],
  );

  redis = createCountingRedis();
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  store = new PgServiceStore(servicePool, logger);

  const config: AppConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
  });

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

test('tier quota calls are free and over-quota calls settle through credits', async () => {
  const email = `metering-flow-${process.pid}@example.com`;
  const user = await store.createUser(email, null);
  const userId = user.id;

  const generated = generateApiKey('live');
  await store.createApiKey(
    userId,
    generated.keyId,
    generated.keyType,
    generated.keyLast4,
    generated.keyHash,
    null,
  );
  const apiKey = generated.plaintext;
  const headers = { authorization: `Bearer ${apiKey}` };

  await servicePool.query(
    'UPDATE users SET tier_id = $1, updated_at = now() WHERE id = $2',
    [TIER_ID, userId],
  );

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
  assert.equal(first.headers['x-credits-remaining'], '10000');
  assert.equal(first.headers['x-tier-cap-remaining'], '1');
  assert.match(String(first.headers['x-tier-reset-at']), /^\d{4}-\d{2}-\d{2}T/);

  // A failed call releases its reservation: quota and credits stay untouched.
  const invalid = await app.inject({
    method: 'GET',
    url: `${url}&unexpected=1`,
    headers,
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(
    invalid.json<{ error: { code: string } }>().error.code,
    'VALIDATION_ERROR',
  );
  assert.equal(invalid.headers['x-credits-remaining'], '10000');
  assert.equal(invalid.headers['x-tier-cap-remaining'], '1');

  const second = await app.inject({ method: 'GET', url, headers });
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers['x-credits-remaining'], '10000');
  assert.equal(second.headers['x-tier-cap-remaining'], '0');

  const third = await app.inject({ method: 'GET', url, headers });
  assert.equal(third.statusCode, 200);
  assert.equal(third.headers['x-credits-remaining'], '9997');
  assert.equal(third.headers['x-tier-cap-remaining'], '0');

  const fourth = await app.inject({ method: 'GET', url, headers });
  assert.equal(fourth.statusCode, 200);
  assert.equal(fourth.headers['x-credits-remaining'], '9994');
  assert.equal(fourth.headers['x-tier-cap-remaining'], '0');

  const balance = await servicePool.query<{ balance: string }>(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId],
  );
  assert.equal(Number(balance.rows[0]!.balance), 9994);

  const transactions = await servicePool.query<{
    amount: string;
    reason: string;
    reference_id: string | null;
  }>(
    `SELECT amount, reason, reference_id FROM credit_transactions
     WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
    [userId],
  );
  assert.equal(transactions.rows.length, 3);
  assert.equal(Number(transactions.rows[0]!.amount), 10_000);
  assert.equal(transactions.rows[0]!.reason, 'topup');

  const apiCalls = transactions.rows.filter((row) => row.reason === 'api_call');
  assert.equal(apiCalls.length, 2);
  assert.deepEqual(
    apiCalls.map((row) => Number(row.amount)),
    [-3, -3],
  );
  assert.deepEqual(
    apiCalls.map((row) => row.reference_id),
    [third.headers['x-request-id'], fourth.headers['x-request-id']],
  );

  const dailyKey = `metering:daily:user:${userId}:${new Date().toISOString().slice(0, 10)}`;
  // Only the two quota-covered searches count; failed and credit-paid calls do not.
  assert.equal(redis.values.get(dailyKey), 2);
  const ttl = redis.ttls.get(dailyKey);
  assert.ok(ttl !== undefined && ttl > 0 && ttl <= 86_400);
});

test('quota-exhausted user without credits is denied until top-up', async () => {
  const user = await store.createUser(
    `metering-no-credits-${process.pid}@example.com`,
    null,
  );
  const headers = await createLiveKeyHeaders(user.id);
  await servicePool.query(
    'UPDATE users SET tier_id = $1, updated_at = now() WHERE id = $2',
    [TIER_ID, user.id],
  );

  const url = '/v1/search?country=IL&queryType=name&q=milk';
  const first = await app.inject({ method: 'GET', url, headers });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['x-credits-remaining'], '0');
  assert.equal(first.headers['x-tier-cap-remaining'], '1');

  const second = await app.inject({ method: 'GET', url, headers });
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers['x-credits-remaining'], '0');
  assert.equal(second.headers['x-tier-cap-remaining'], '0');

  const denied = await app.inject({ method: 'GET', url, headers });
  assert.equal(denied.statusCode, 429);
  assert.equal(
    denied.json<{ error: { code: string } }>().error.code,
    'INSUFFICIENT_CREDITS',
  );
  assert.equal(denied.headers['x-tier-cap-remaining'], '0');
  assert.equal(denied.headers['x-credits-remaining'], '0');
  assert.equal(denied.headers['retry-after'], '0');

  const paidBefore = await servicePool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM credit_transactions WHERE user_id = $1',
    [user.id],
  );
  assert.equal(Number(paidBefore.rows[0]!.count), 0);

  const topUp = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers,
    payload: { pack_id: 'pack_10usd' },
  });
  assert.equal(topUp.statusCode, 200);

  const retry = await app.inject({ method: 'GET', url, headers });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.headers['x-credits-remaining'], '9997');
  assert.equal(retry.headers['x-tier-cap-remaining'], '0');

  const dailyKey = `metering:daily:user:${user.id}:${new Date().toISOString().slice(0, 10)}`;
  assert.equal(redis.values.get(dailyKey), 2);
});

async function createLiveKeyHeaders(
  userId: string,
): Promise<{ authorization: string }> {
  const generated = generateApiKey('live');
  await store.createApiKey(
    userId,
    generated.keyId,
    generated.keyType,
    generated.keyLast4,
    generated.keyHash,
    null,
  );
  return { authorization: `Bearer ${generated.plaintext}` };
}

test('two live keys owned by one user share the daily cap independently from other users', async () => {
  const firstUser = await store.createUser(
    `metering-shared-a-${process.pid}@example.com`,
    null,
  );
  const secondUser = await store.createUser(
    `metering-shared-b-${process.pid}@example.com`,
    null,
  );

  await servicePool.query(
    'UPDATE users SET tier_id = $1, updated_at = now() WHERE id = ANY($2::uuid[])',
    [TIER_ID, [firstUser.id, secondUser.id]],
  );

  const firstKeyHeaders = await createLiveKeyHeaders(firstUser.id);
  const secondKeyHeaders = await createLiveKeyHeaders(firstUser.id);
  const otherUserHeaders = await createLiveKeyHeaders(secondUser.id);

  const firstTopUp = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers: firstKeyHeaders,
    payload: { pack_id: 'pack_10usd' },
  });
  assert.equal(firstTopUp.statusCode, 200);

  const secondTopUp = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers: otherUserHeaders,
    payload: { pack_id: 'pack_10usd' },
  });
  assert.equal(secondTopUp.statusCode, 200);

  const url = '/v1/search?country=IL&queryType=name&q=milk';
  const today = new Date().toISOString().slice(0, 10);
  const firstUserDailyKey = `metering:daily:user:${firstUser.id}:${today}`;
  const secondUserDailyKey = `metering:daily:user:${secondUser.id}:${today}`;

  const firstKeyCall = await app.inject({
    method: 'GET',
    url,
    headers: firstKeyHeaders,
  });
  assert.equal(firstKeyCall.statusCode, 200);
  assert.equal(firstKeyCall.headers['x-tier-cap-remaining'], '1');
  assert.equal(firstKeyCall.headers['x-credits-remaining'], '10000');
  assert.equal(redis.values.get(firstUserDailyKey), 1);

  // A failed request on the second key releases the shared user reservation.
  const failedCall = await app.inject({
    method: 'GET',
    url: `${url}&unexpected=1`,
    headers: secondKeyHeaders,
  });
  assert.equal(failedCall.statusCode, 400);
  assert.equal(
    failedCall.json<{ error: { code: string } }>().error.code,
    'VALIDATION_ERROR',
  );
  assert.equal(failedCall.headers['x-tier-cap-remaining'], '1');
  assert.equal(failedCall.headers['x-credits-remaining'], '10000');
  assert.equal(redis.values.get(firstUserDailyKey), 1);

  const secondKeyCall = await app.inject({
    method: 'GET',
    url,
    headers: secondKeyHeaders,
  });
  assert.equal(secondKeyCall.statusCode, 200);
  assert.equal(secondKeyCall.headers['x-tier-cap-remaining'], '0');
  assert.equal(secondKeyCall.headers['x-credits-remaining'], '10000');
  assert.equal(redis.values.get(firstUserDailyKey), 2);

  // Once the shared quota is exhausted, both keys pay from credits without inflating the counter.
  const secondKeyOverage = await app.inject({
    method: 'GET',
    url,
    headers: secondKeyHeaders,
  });
  assert.equal(secondKeyOverage.statusCode, 200);
  assert.equal(secondKeyOverage.headers['x-tier-cap-remaining'], '0');
  assert.equal(secondKeyOverage.headers['x-credits-remaining'], '9997');
  assert.equal(redis.values.get(firstUserDailyKey), 2);

  const firstKeyOverage = await app.inject({
    method: 'GET',
    url,
    headers: firstKeyHeaders,
  });
  assert.equal(firstKeyOverage.statusCode, 200);
  assert.equal(firstKeyOverage.headers['x-tier-cap-remaining'], '0');
  assert.equal(firstKeyOverage.headers['x-credits-remaining'], '9994');
  assert.equal(redis.values.get(firstUserDailyKey), 2);

  // A second user on the same tier still has a full daily quota.
  const otherUserFirst = await app.inject({
    method: 'GET',
    url,
    headers: otherUserHeaders,
  });
  assert.equal(otherUserFirst.statusCode, 200);
  assert.equal(otherUserFirst.headers['x-tier-cap-remaining'], '1');
  assert.equal(otherUserFirst.headers['x-credits-remaining'], '10000');
  assert.equal(redis.values.get(secondUserDailyKey), 1);

  const otherUserSecond = await app.inject({
    method: 'GET',
    url,
    headers: otherUserHeaders,
  });
  assert.equal(otherUserSecond.statusCode, 200);
  assert.equal(otherUserSecond.headers['x-tier-cap-remaining'], '0');
  assert.equal(otherUserSecond.headers['x-credits-remaining'], '10000');
  assert.equal(redis.values.get(secondUserDailyKey), 2);
});
