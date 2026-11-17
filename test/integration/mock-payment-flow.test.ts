import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import pg from 'pg';

import { generateApiKey } from '../../src/auth/api-keys.ts';
import { hashPassword } from '../../src/auth/password.ts';
import { buildApp } from '../../src/app.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogReader, CatalogStore } from '../../src/db/catalog.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import type { RedisInstance } from '../../src/db/redis.ts';
import { createApiKeyMiddleware } from '../../src/http/api-key-middleware.ts';
import type { MeteringDeps } from '../../src/http/metering-middleware.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PASSWORD = 'password123';

let app: FastifyInstance;
let sandboxPool: pg.Pool;
let apiKey: string;
let userId: string;

function fakeCatalog(): CatalogStore {
  const reader: CatalogReader = {
    async findBySku() { return []; },
    async findNameCandidates() { return []; },
  };
  return {
    async withSnapshot<T>(fn: (snapshot: CatalogReader) => Promise<T>): Promise<T> {
      return fn(reader);
    },
  };
}

function fakeRedis(): RedisInstance {
  const pipeline = {
    get: () => pipeline,
    incr: () => pipeline,
    expire: () => pipeline,
    async exec() {
      return [];
    },
  };
  return { pipeline: () => pipeline } as unknown as RedisInstance;
}

before(async () => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-32-characters-minimum';
  process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

  const catalogUrl = await localTestDatabase();
  const productionServiceUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_service'
  );
  const sandboxUrl = catalogUrl.replace('/supermarket_api_test', '/sandbox_service');

  const adminPool = new pg.Pool({
    connectionString: catalogUrl.replace('/supermarket_api_test', '/postgres'),
    max: 1,
  });
  try {
    await adminPool.query('CREATE DATABASE sandbox_service');
  } finally {
    await adminPool.end();
  }

  const schemaPool = new pg.Pool({ connectionString: sandboxUrl, max: 1 });
  try {
    const schema = readFileSync(
      path.join(__dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
      'utf-8'
    );
    await schemaPool.query(schema);
  } finally {
    await schemaPool.end();
  }

  sandboxPool = createServicePool(sandboxUrl, 15_000);
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const store = new PgServiceStore(sandboxPool, logger);
  const user = await store.createUser(
    `mock-payment-flow-${process.pid}@example.com`,
    await hashPassword(PASSWORD)
  );
  userId = user.id;
  await store.updateCreditBalance(userId, 0);

  const generated = generateApiKey('test');
  apiKey = generated.plaintext;
  await store.createApiKey(
    userId,
    generated.keyId,
    'test',
    generated.keyLast4,
    generated.keyHash,
    null
  );

  const config: AppConfig = {
    port: 3000,
    host: '0.0.0.0',
    logLevel: 'error',
    logEnv: 'test',
    appVersion: 'test',
    staleAfterHours: 48,
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: productionServiceUrl,
    redisUrl: 'redis://localhost:6379',
    apiKeyPepper: process.env.API_KEY_PEPPER!,
    githubRepository: '',
    githubWorkflowId: '',
    githubRef: '',
    githubToken: '',
    dbQueryTimeoutMs: 15_000,
    requestTimeoutMs: 30_000,
    searchRateLimitPerMinute: 60,
    refreshRateLimitPerMinute: 5,
    dbConcurrency: 2,
    sandboxPayments: { enabled: true, serviceDatabaseUrl: sandboxUrl },
  };

  const metering: MeteringDeps = {
    servicePool: sandboxPool,
    redis: fakeRedis(),
    logger,
  };
  app = buildApp({
    config,
    logger,
    servicePool: sandboxPool,
    sandboxServicePool: sandboxPool,
    catalog: fakeCatalog(),
    metering,
  });

  // Stand-in for the metered API key middleware. It uses the real sandbox
  // database, so the balance and ledger assertions cover the real credit path.
  const requireApiKey = createApiKeyMiddleware(sandboxPool, logger);
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/v1/refreshes')) {
      await requireApiKey(request, reply);
    }
  });
  app.post('/v1/refreshes', async () => ({ ok: true }));
});

after(async () => {
  await app.close();
  await sandboxPool.end();
  await stopLocalTestDatabase();
});

test('out of credits → mock top-up → retry succeeds in the sandbox', async () => {
  const exhausted = await app.inject({
    method: 'POST',
    url: '/v1/refreshes',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: {},
  });
  assert.equal(exhausted.statusCode, 429);
  assert.equal(
    exhausted.json<{ error: { code: string } }>().error.code,
    'INSUFFICIENT_CREDITS'
  );
  assert.equal(exhausted.headers['x-payment-mode'], 'mock');

  const referenceId = `sandbox-flow-${process.pid}`;
  const payment = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/mock-payment',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: { pack_id: 'pack_10usd', reference_id: referenceId },
  });
  assert.equal(payment.statusCode, 200);
  assert.deepEqual(payment.json(), {
    payment_mode: 'mock',
    reference_id: referenceId,
    pack_id: 'pack_10usd',
    credits_added: 10000,
    previous_balance: 0,
    new_balance: 10000,
  });

  const retry = await app.inject({
    method: 'POST',
    url: '/v1/refreshes',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: {},
  });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.headers['x-credits-remaining'], '9999');

  const balance = await sandboxPool.query(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId]
  );
  assert.equal(Number(balance.rows[0]?.balance), 9999);

  const ledger = await sandboxPool.query(
    `SELECT amount, reason, reference_id FROM credit_transactions
     WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
    [userId]
  );
  const entries = ledger.rows.map((row) => ({
    amount: Number(row.amount),
    reason: row.reason,
    referenceId: row.reference_id as string | null,
  }));
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    amount: 10000,
    reason: 'x402_topup',
    referenceId: `mock:${referenceId}`,
  });
  assert.equal(entries[1]?.amount, -1);
  assert.equal(entries[1]?.reason, 'api_call');
  assert.match(entries[1]?.referenceId ?? '', /^\/v1\/refreshes:/);
});
