import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import pg from 'pg';

import { generateApiKey } from '../../src/auth/api-keys.ts';
import { CSRF_HEADER, csrfProof } from '../../src/auth/csrf.ts';
import { SessionService } from '../../src/auth/session.ts';
import { sessionCookieName } from '../../src/auth/session-http.ts';
import { buildApp } from '../../src/app.ts';
import { createTestConfig } from '../fixtures/config.ts';
import type { AppConfig } from '../../src/config.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type { Logger } from '../../src/logger/types.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let servicePool: pg.Pool;
let store: PgServiceStore;
let logger: Logger;
let catalogUrl: string;
let serviceUrl: string;
let app: FastifyInstance;

before(async () => {
  process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

  catalogUrl = await localTestDatabase();
  serviceUrl = catalogUrl.replace(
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
    const schema = readFileSync(
      path.join(__dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
      'utf-8'
    );
    await schemaPool.query(schema);
  } finally {
    await schemaPool.end();
  }

  servicePool = createServicePool(serviceUrl, 15_000);

  const config: AppConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
  });

  logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  store = new PgServiceStore(servicePool, logger);

  app = buildApp({
    config,
    logger,
    servicePool,
    serviceStore: store,
  });
});

after(async () => {
  await app.close();
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('tiers → top-up updates the balance and ledger', async () => {
  const email = `billing-flow-${process.pid}@example.com`;
  const user = await store.createUser(email, null);
  const userId = user.id;

  const generated = generateApiKey('live');
  await store.createApiKey(
    userId,
    generated.keyId,
    generated.keyType,
    generated.keyLast4,
    generated.keyHash,
    null
  );
  const apiKey = generated.plaintext;

  const tiers = await app.inject({ method: 'GET', url: '/v1/billing/tiers' });
  assert.equal(tiers.statusCode, 200);
  assert.equal(tiers.json<{ tiers: unknown[] }>().tiers.length, 3);

  const firstTopUp = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: { pack_id: 'pack_10usd' },
  });
  assert.equal(firstTopUp.statusCode, 200);
  const firstBody = firstTopUp.json<{
    developer_id: string;
    previous_balance: number;
    added_credits: number;
    new_balance: number;
    transaction_id: string;
  }>();
  assert.equal(firstBody.developer_id, userId);
  assert.equal(firstBody.previous_balance, 0);
  assert.equal(firstBody.added_credits, 10000);
  assert.equal(firstBody.new_balance, 10000);
  assert.ok(firstBody.transaction_id);

  let balance = await servicePool.query(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId]
  );
  assert.equal(Number(balance.rows[0]!.balance), 10000);

  const secondTopUp = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: { pack_id: 'pack_50usd' },
  });
  assert.equal(secondTopUp.statusCode, 200);
  const secondBody = secondTopUp.json<{ previous_balance: number; new_balance: number }>();
  assert.equal(secondBody.previous_balance, 10000);
  assert.equal(secondBody.new_balance, 65000);

  balance = await servicePool.query(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId]
  );
  assert.equal(Number(balance.rows[0]!.balance), 65000);

  const transactions = await servicePool.query(
    `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
     WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
    [userId]
  );
  assert.equal(transactions.rows.length, 2);
  assert.equal(Number(transactions.rows[0]!.amount), 10000);
  assert.equal(Number(transactions.rows[0]!.amount_cents), 1000);
  assert.equal(transactions.rows[0]!.reason, 'topup');
  assert.match(transactions.rows[0]!.reference_id, /^pack_10usd:/);
  assert.equal(Number(transactions.rows[1]!.amount), 55000);
  assert.equal(Number(transactions.rows[1]!.amount_cents), 5000);
  assert.equal(transactions.rows[1]!.reason, 'topup');
  assert.match(transactions.rows[1]!.reference_id, /^pack_50usd:/);

  // The balance can cover at least one search at the free tier's rate.
  assert.ok(Number(balance.rows[0]!.balance) >= 1);
});

test('console mock top-up persists catalog cents, enforces policy, and rejects reference conflicts', async () => {
  const email = `billing-console-flow-${process.pid}@example.com`;
  const user = await store.createUser(email, null);
  const session = await new SessionService(store).issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  const generated = generateApiKey('live');
  await store.createApiKey(
    user.id,
    generated.keyId,
    generated.keyType,
    generated.keyLast4,
    generated.keyHash,
    null
  );

  // Default test config leaves console mock top-up disabled.
  const defaultPacks = await app.inject({ method: 'GET', url: '/v1/billing/packs' });
  assert.equal(defaultPacks.statusCode, 200);
  assert.equal(defaultPacks.json<{ mock_topup_enabled: boolean }>().mock_topup_enabled, false);

  const stagingConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
    logEnv: 'staging',
    billing: { mockTopUpEnabled: true },
  });
  const stagingApp = buildApp({
    config: stagingConfig,
    logger,
    servicePool,
    serviceStore: store,
  });

  const productionConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
    logEnv: 'production',
    billing: { mockTopUpEnabled: true },
  });
  const productionApp = buildApp({
    config: productionConfig,
    logger,
    servicePool,
    serviceStore: store,
  });

  try {
    const stagingPacks = await stagingApp.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(stagingPacks.statusCode, 200);
    assert.equal(stagingPacks.json<{ mock_topup_enabled: boolean }>().mock_topup_enabled, true);

    const sessionHeaders = {
      cookie: `${sessionCookieName(stagingConfig.auth)}=${session.secret}`,
      origin: stagingConfig.auth.appOrigin,
      [CSRF_HEADER]: csrfProof(session.secret, 'session'),
    };
    const purchase = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: sessionHeaders,
      payload: { pack_id: 'pack_10usd', reference_id: 'staging-ref-1' },
    });
    assert.equal(purchase.statusCode, 200);
    assert.equal(purchase.json<{ new_balance: number }>().new_balance, 10000);

    const exactReplay = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: sessionHeaders,
      payload: { pack_id: 'pack_10usd', reference_id: 'staging-ref-1' },
    });
    assert.equal(exactReplay.statusCode, 409);
    assert.equal(
      exactReplay.json<{ error: { code: string } }>().error.code,
      'DUPLICATE_TRANSACTION'
    );

    const conflictingReplay = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: sessionHeaders,
      payload: { pack_id: 'pack_50usd', reference_id: 'staging-ref-1' },
    });
    assert.equal(conflictingReplay.statusCode, 409);
    assert.equal(
      conflictingReplay.json<{ error: { code: string } }>().error.code,
      'PAYMENT_REFERENCE_CONFLICT'
    );

    // Production blocks console mock top-up even when flagged on, but retains standard API top-up.
    const productionPacks = await productionApp.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(productionPacks.statusCode, 200);
    assert.equal(
      productionPacks.json<{ mock_topup_enabled: boolean }>().mock_topup_enabled,
      false
    );

    const productionMock = await productionApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: `${sessionCookieName(productionConfig.auth)}=${session.secret}`,
        origin: productionConfig.auth.appOrigin,
        [CSRF_HEADER]: csrfProof(session.secret, 'session'),
      },
      payload: { pack_id: 'pack_50usd', reference_id: 'prod-ref-1' },
    });
    assert.equal(productionMock.statusCode, 403);
    assert.equal(
      productionMock.json<{ error: { code: string } }>().error.code,
      'MOCK_TOPUP_DISABLED'
    );

    const productionApiTopUp = await productionApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/topup',
      headers: { authorization: `Bearer ${generated.plaintext}` },
      payload: { pack_id: 'pack_50usd', reference_id: 'prod-api-ref-1' },
    });
    assert.equal(productionApiTopUp.statusCode, 200);

    const balance = await servicePool.query(
      'SELECT balance FROM credit_balances WHERE user_id = $1',
      [user.id]
    );
    assert.equal(Number(balance.rows[0]!.balance), 65000);

    const transactions = await servicePool.query(
      `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
       WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
      [user.id]
    );
    assert.equal(transactions.rows.length, 2);
    assert.equal(Number(transactions.rows[0]!.amount), 10000);
    assert.equal(Number(transactions.rows[0]!.amount_cents), 1000);
    assert.equal(transactions.rows[0]!.reason, 'mock_topup');
    assert.equal(transactions.rows[0]!.reference_id, 'staging-ref-1');
    assert.equal(Number(transactions.rows[1]!.amount), 55000);
    assert.equal(Number(transactions.rows[1]!.amount_cents), 5000);
    assert.equal(transactions.rows[1]!.reason, 'topup');
    assert.equal(transactions.rows[1]!.reference_id, 'prod-api-ref-1');
  } finally {
    await stagingApp.close();
    await productionApp.close();
  }
});

test('billing summary includes just-committed purchases and isolates accounts', async () => {
  const userA = await store.createUser(`billing-summary-a-${process.pid}@example.com`, null);
  const userB = await store.createUser(`billing-summary-b-${process.pid}@example.com`, null);
  const sessions = new SessionService(store);
  const sessionA = await sessions.issue({
    userId: userA.id,
    securityVersion: userA.securityVersion,
    signInMethod: 'password',
  });
  const sessionB = await sessions.issue({
    userId: userB.id,
    securityVersion: userB.securityVersion,
    signInMethod: 'password',
  });
  const generatedA = generateApiKey('live');
  await store.createApiKey(
    userA.id,
    generatedA.keyId,
    generatedA.keyType,
    generatedA.keyLast4,
    generatedA.keyHash,
    null
  );

  const stagingConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
    logEnv: 'staging',
    billing: { mockTopUpEnabled: true },
  });
  const stagingApp = buildApp({
    config: stagingConfig,
    logger,
    servicePool,
    serviceStore: store,
  });
  const readSummary = async (session: { secret: string }, query = '') => {
    const response = await stagingApp.inject({
      method: 'GET',
      url: `/v1/billing/summary${query}`,
      headers: { cookie: `${sessionCookieName(stagingConfig.auth)}=${session.secret}` },
    });
    assert.equal(response.statusCode, 200);
    return response.json<{
      period: string;
      as_of: string;
      credits_used: number;
      money_spent_cents: number;
      has_unpriced_purchases: boolean;
    }>();
  };
  const mockTopUp = (session: { secret: string }, packId: string, referenceId: string) =>
    stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: `${sessionCookieName(stagingConfig.auth)}=${session.secret}`,
        origin: stagingConfig.auth.appOrigin,
        [CSRF_HEADER]: csrfProof(session.secret, 'session'),
      },
      payload: { pack_id: packId, reference_id: referenceId },
    });

  try {
    assert.deepEqual(
      { ...(await readSummary(sessionA)), as_of: 'any' },
      {
        period: '30d',
        as_of: 'any',
        credits_used: 0,
        money_spent_cents: 0,
        has_unpriced_purchases: false,
      }
    );

    // Each fresh summary immediately after a committed purchase includes it.
    assert.equal((await mockTopUp(sessionA, 'pack_10usd', 'summary-ref-1')).statusCode, 200);
    const afterMock = await readSummary(sessionA);
    assert.equal(afterMock.money_spent_cents, 1000);

    const apiTopUp = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/topup',
      headers: { authorization: `Bearer ${generatedA.plaintext}` },
      payload: { pack_id: 'pack_50usd', reference_id: 'summary-api-ref-1' },
    });
    assert.equal(apiTopUp.statusCode, 200);
    const afterApi = await readSummary(sessionA);
    assert.equal(afterApi.money_spent_cents, 6000);
    assert.equal(afterApi.has_unpriced_purchases, false);

    const latest = await servicePool.query(
      'SELECT max(created_at) AS latest FROM credit_transactions WHERE user_id = $1',
      [userA.id]
    );
    assert.ok(Date.parse(afterApi.as_of) > (latest.rows[0]!.latest as Date).getTime());

    // Another account's purchase never leaks into A's totals, in either direction.
    assert.equal((await mockTopUp(sessionB, 'pack_100usd', 'summary-ref-1')).statusCode, 200);
    assert.equal((await readSummary(sessionA)).money_spent_cents, 6000);
    assert.equal((await readSummary(sessionB)).money_spent_cents, 10000);

    // Fixed clock: boundary rows land exactly on the inclusive start and exclusive end.
    const now = new Date();
    const fixedApp = buildApp({
      config: stagingConfig,
      logger,
      servicePool,
      serviceStore: store,
      now: () => now,
    });
    try {
      const dayMs = 24 * 60 * 60 * 1000;
      const insert = (userId: string, amount: number, reason: string, cents: number | null, at: Date) =>
        servicePool.query(
          `INSERT INTO credit_transactions (user_id, amount, amount_cents, reason, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [userId, amount, cents, reason, at]
        );
      await insert(userA.id, -40, 'api_call', null, new Date(now.getTime() - 30 * dayMs));
      await insert(userA.id, -400, 'api_call', null, new Date(now.getTime() - 30 * dayMs - 1));
      await insert(userA.id, -4000, 'api_call', null, now);
      await insert(userA.id, 10000, 'x402_topup', null, new Date(now.getTime() - dayMs));
      await insert(userB.id, -9, 'api_call', null, new Date(now.getTime() - dayMs));

      const response = await fixedApp.inject({
        method: 'GET',
        url: '/v1/billing/summary?period=30d',
        headers: { cookie: `${sessionCookieName(stagingConfig.auth)}=${sessionA.secret}` },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        period: '30d',
        as_of: now.toISOString(),
        credits_used: 40,
        money_spent_cents: 6000,
        has_unpriced_purchases: true,
      });
    } finally {
      await fixedApp.close();
    }
  } finally {
    await stagingApp.close();
  }
});
