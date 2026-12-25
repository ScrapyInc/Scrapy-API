import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../../src/app.ts';
import { generateApiKey } from '../../src/auth/api-keys.ts';
import { hashPassword } from '../../src/auth/password.ts';
import type { AppConfig } from '../../src/config.ts';
import type { CatalogReader, CatalogStore } from '../../src/db/catalog.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import type { MeteringDeps } from '../../src/http/metering-middleware.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { testSearchConfig } from '../fixtures/search-config.ts';
import { must } from '../helpers/assert.ts';
import { createStubRedis, type TestAppRedis } from '../helpers/store-stubs.ts';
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
    findBySku: () => Promise.resolve([]),
    findNameCandidates: () => Promise.resolve([]),
  };
  return {
    withSnapshot<T>(fn: (snapshot: CatalogReader) => Promise<T>): Promise<T> {
      return fn(reader);
    },
  };
}

function fakeRedis(): TestAppRedis {
  const values = new Map<string, number>();
  const pipeline = (): ReturnType<TestAppRedis['pipeline']> => {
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

before(async () => {
  process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

  const catalogUrl = await localTestDatabase();
  const productionServiceUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_service',
  );
  const sandboxUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/sandbox_service',
  );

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
      'utf-8',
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
    await hashPassword(PASSWORD),
  );
  userId = user.id;
  await store.updateCreditBalance(userId, 0);

  // Exhaust the tier quota so search calls must be paid from credits.
  await sandboxPool.query(
    `INSERT INTO tiers (id, name, daily_search_cap, monthly_search_cap, credit_per_search)
     VALUES ('mock_payment_no_quota', 'Mock payment no quota', 0, NULL, 1)
     ON CONFLICT (id) DO UPDATE SET
       daily_search_cap = EXCLUDED.daily_search_cap,
       monthly_search_cap = EXCLUDED.monthly_search_cap,
       credit_per_search = EXCLUDED.credit_per_search`,
  );
  await sandboxPool.query(
    'UPDATE users SET tier_id = $1, updated_at = now() WHERE id = $2',
    ['mock_payment_no_quota', userId],
  );

  const generated = generateApiKey('test');
  apiKey = generated.plaintext;
  await store.createApiKey(
    userId,
    generated.keyId,
    'test',
    generated.keyLast4,
    generated.keyHash,
    null,
  );

  const config: AppConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: productionServiceUrl,
    apiKeyPepper: must(process.env.API_KEY_PEPPER, 'API_KEY_PEPPER required'),
    sandboxPayments: { enabled: true, serviceDatabaseUrl: sandboxUrl },
  });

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
    searchConfig: testSearchConfig,
    metering,
  });
});

after(async () => {
  await app.close();
  await sandboxPool.end();
  await stopLocalTestDatabase();
});

test('out of quota and credits → mock top-up → retry succeeds in the sandbox', async () => {
  const exhausted = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=test',
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(exhausted.statusCode, 429);
  assert.equal(
    exhausted.json<{ error: { code: string } }>().error.code,
    'INSUFFICIENT_CREDITS',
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

  const replay = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/mock-payment',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: { pack_id: 'pack_10usd', reference_id: referenceId },
  });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json<{ credits_added: number }>().credits_added, 10000);

  const retry = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=test',
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.headers['x-credits-remaining'], '9999');

  const balance = await sandboxPool.query<{ balance: string }>(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId],
  );
  const balanceRow = must(balance.rows[0], 'expected balance row');
  assert.equal(Number(balanceRow.balance), 9999);

  const ledger = await sandboxPool.query<{
    amount: string;
    amount_cents: string | null;
    reason: string;
    reference_id: string | null;
  }>(
    `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
     WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
    [userId],
  );
  const entries = ledger.rows.map((row) => ({
    amount: Number(row.amount),
    amountCents: row.amount_cents === null ? null : Number(row.amount_cents),
    reason: row.reason,
    referenceId: row.reference_id,
  }));
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    amount: 10000,
    amountCents: 1000,
    reason: 'x402_topup',
    referenceId: `mock:${referenceId}`,
  });
  const debitEntry = must(entries[1], 'expected debit entry');
  assert.equal(debitEntry.amount, -1);
  assert.equal(debitEntry.amountCents, null);
  assert.equal(debitEntry.reason, 'api_call');
  assert.match(
    debitEntry.referenceId ?? '',
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
});
