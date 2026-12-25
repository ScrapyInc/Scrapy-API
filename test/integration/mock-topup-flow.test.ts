import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import pg from 'pg';

import { buildApp } from '../../src/app.ts';
import { csrfProof } from '../../src/auth/csrf.ts';
import type { AppConfig } from '../../src/config.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { must } from '../helpers/assert.ts';
import { createStubRedis } from '../helpers/store-stubs.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOCAL_ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery';
const EMAIL_PREFIX = `mock-topup-flow-${process.pid}-`;

const OK_REDIS = createStubRedis({
  eval: () => Promise.resolve(1),
});

let servicePool: pg.Pool;
let store: PgServiceStore;
let app: FastifyInstance;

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
    const schema = readFileSync(
      path.join(__dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
      'utf-8',
    );
    await schemaPool.query(schema);
  } finally {
    await schemaPool.end();
  }

  servicePool = createServicePool(serviceUrl, 15_000);

  const config: AppConfig = createTestConfig({
    databaseUrl: catalogUrl,
    serviceDatabaseUrl: serviceUrl,
    billing: { mockTopUpEnabled: true },
  });

  const logger = createLoggerFactory({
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
    redis: OK_REDIS,
  });
});

after(async () => {
  await servicePool.query('DELETE FROM users WHERE email LIKE $1', [
    `${EMAIL_PREFIX}%`,
  ]);
  await app.close();
  await servicePool.end();
  await stopLocalTestDatabase();
});

function readSessionCookie(response: { headers: Record<string, unknown> }): {
  cookie: string;
  secret: string;
} {
  const raw = String(response.headers['set-cookie']);
  const match =
    /((?:__Host-)?scrapy-session(?:-local)?=([A-Za-z0-9_-]{43}))/.exec(raw);
  assert.ok(match, raw);
  return {
    cookie: must(match[1], 'expected cookie'),
    secret: must(match[2], 'expected secret'),
  };
}

async function signUpOverHttp(email: string): Promise<{
  userId: string;
  cookie: string;
  secret: string;
}> {
  const csrfResponse = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: LOCAL_ORIGIN },
  });
  assert.equal(csrfResponse.statusCode, 200);
  const contextCookie = must(
    String(csrfResponse.headers['set-cookie']).split(';')[0],
    'expected context cookie',
  );
  const contextToken = csrfResponse.json<{ token: string }>().token;

  const signupResponse = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: contextCookie,
      'content-type': 'application/json',
      'x-csrf-token': contextToken,
    },
    payload: {
      email,
      password: PASSWORD,
    },
  });
  assert.equal(signupResponse.statusCode, 201);

  const { user } = signupResponse.json<{ user: { id: string } }>();
  const { cookie, secret } = readSessionCookie(signupResponse);
  return { userId: user.id, cookie, secret };
}

function postMockTopUp(
  session: { cookie: string; secret: string },
  payload: { pack_id: string; reference_id: string },
) {
  return app.inject({
    method: 'POST',
    url: '/v1/billing/credits/mock-topup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: session.cookie,
      'content-type': 'application/json',
      'x-csrf-token': csrfProof(session.secret, 'session'),
    },
    payload,
  });
}

test('session signup → mock top-up updates balance, enforces idempotency, and writes ledger', async () => {
  const email = `${EMAIL_PREFIX}${Date.now()}@example.com`;
  const session = await signUpOverHttp(email);
  const firstReferenceId = 'mock-topup-ref-1';
  const secondReferenceId = 'mock-topup-ref-2';

  try {
    const firstTopUp = await postMockTopUp(session, {
      pack_id: 'pack_10usd',
      reference_id: firstReferenceId,
    });
    assert.equal(firstTopUp.statusCode, 200);
    const firstBody = firstTopUp.json<{
      developer_id: string;
      previous_balance: number;
      added_credits: number;
      new_balance: number;
      transaction_id: string;
    }>();
    assert.equal(firstBody.developer_id, session.userId);
    assert.equal(firstBody.previous_balance, 0);
    assert.equal(firstBody.added_credits, 10000);
    assert.equal(firstBody.new_balance, 10000);
    assert.ok(firstBody.transaction_id);

    let balance = await servicePool.query<{ balance: string }>(
      'SELECT balance FROM credit_balances WHERE user_id = $1',
      [session.userId],
    );
    assert.equal(balance.rows.length, 1);
    const firstBalanceRow = must(balance.rows[0], 'expected balance row');
    assert.equal(Number(firstBalanceRow.balance), 10000);

    let transactions = await servicePool.query<{
      amount: string;
      amount_cents: string | null;
      reason: string;
      reference_id: string | null;
    }>(
      `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
       WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
      [session.userId],
    );
    assert.equal(transactions.rows.length, 1);
    const firstTx = must(transactions.rows[0], 'expected first transaction');
    assert.equal(Number(firstTx.amount), 10000);
    assert.equal(Number(firstTx.amount_cents), 1000);
    assert.equal(firstTx.reason, 'mock_topup');
    assert.equal(firstTx.reference_id, firstReferenceId);

    const duplicateTopUp = await postMockTopUp(session, {
      pack_id: 'pack_10usd',
      reference_id: firstReferenceId,
    });
    assert.equal(duplicateTopUp.statusCode, 409);
    const duplicateBody = duplicateTopUp.json<{ error: { code: string } }>();
    assert.equal(duplicateBody.error.code, 'DUPLICATE_TRANSACTION');

    const conflictingTopUp = await postMockTopUp(session, {
      pack_id: 'pack_50usd',
      reference_id: firstReferenceId,
    });
    assert.equal(conflictingTopUp.statusCode, 409);
    const conflictingBody = conflictingTopUp.json<{
      error: { code: string };
    }>();
    assert.equal(conflictingBody.error.code, 'PAYMENT_REFERENCE_CONFLICT');

    balance = await servicePool.query<{ balance: string }>(
      'SELECT balance FROM credit_balances WHERE user_id = $1',
      [session.userId],
    );
    const replayBalanceRow = must(balance.rows[0], 'expected balance row');
    assert.equal(Number(replayBalanceRow.balance), 10000);

    transactions = await servicePool.query<{
      amount: string;
      amount_cents: string | null;
      reason: string;
      reference_id: string | null;
    }>(
      `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
       WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
      [session.userId],
    );
    assert.equal(transactions.rows.length, 1);

    const secondTopUp = await postMockTopUp(session, {
      pack_id: 'pack_50usd',
      reference_id: secondReferenceId,
    });
    assert.equal(secondTopUp.statusCode, 200);
    const secondBody = secondTopUp.json<{
      previous_balance: number;
      added_credits: number;
      new_balance: number;
    }>();
    assert.equal(secondBody.previous_balance, 10000);
    assert.equal(secondBody.added_credits, 55000);
    assert.equal(secondBody.new_balance, 65000);

    balance = await servicePool.query<{ balance: string }>(
      'SELECT balance FROM credit_balances WHERE user_id = $1',
      [session.userId],
    );
    const finalBalanceRow = must(balance.rows[0], 'expected balance row');
    assert.equal(Number(finalBalanceRow.balance), 65000);

    transactions = await servicePool.query<{
      amount: string;
      amount_cents: string | null;
      reason: string;
      reference_id: string | null;
    }>(
      `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
       WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
      [session.userId],
    );
    assert.equal(transactions.rows.length, 2);
    const secondTx = must(transactions.rows[1], 'expected second transaction');
    assert.equal(Number(secondTx.amount), 55000);
    assert.equal(Number(secondTx.amount_cents), 5000);
    assert.equal(secondTx.reason, 'mock_topup');
    assert.equal(secondTx.reference_id, secondReferenceId);
  } finally {
    await servicePool.query('DELETE FROM users WHERE email LIKE $1', [
      `${EMAIL_PREFIX}%`,
    ]);
  }
});
