import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { generateApiKey } from '../../../src/auth/api-keys.ts';
import { CSRF_HEADER, csrfProof } from '../../../src/auth/csrf.ts';
import { SessionService } from '../../../src/auth/session.ts';
import { buildApp } from '../../../src/app.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import {
  cleanupBillingTestData,
  createTestApp,
  createTestConfig,
  createTestServicePool,
  createTestServiceStore,
  readBalance,
  readTransactions,
} from './helpers.ts';

const config = createTestConfig();
const pool = createTestServicePool(config);
const store = createTestServiceStore(pool);
const app = createTestApp(pool, config, store);

after(async () => {
  await app.close();
  await pool.end();
});

test('GET /v1/billing/balance requires a session', async () => {
  const response = await app.inject({ method: 'GET', url: '/v1/billing/balance' });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json<{ error: { code: string } }>().error.code, 'UNAUTHORIZED');
});

test('GET /v1/billing/balance returns zero without creating a balance row', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });
    assert.equal(await readBalance(pool, user.id), null);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/balance',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { balance: 0, updated_at: null });
    assert.equal(await readBalance(pool, user.id), null);
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/transactions requires a session', async () => {
  const response = await app.inject({ method: 'GET', url: '/v1/billing/transactions' });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json<{ error: { code: string } }>().error.code, 'UNAUTHORIZED');
});

test('GET /v1/billing/transactions rejects invalid limit', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions?limit=0',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json<{ error: { code: string } }>()!.error.code, 'INVALID_LIMIT');
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/transactions rejects limit over maximum', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions?limit=101',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json<{ error: { code: string } }>()!.error.code, 'INVALID_LIMIT');
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/transactions rejects negative offset', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions?offset=-1',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json<{ error: { code: string } }>()!.error.code, 'INVALID_OFFSET');
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/transactions returns empty page for user with no transactions', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 200);
    const body = response.json<{
      transactions: Array<{ id: string; amount: number; reason: string; reference_id: string | null; created_at: string }>;
      limit: number;
      offset: number;
      has_more: boolean;
    }>()!;
    assert.deepEqual(body.transactions, []);
    assert.equal(body.limit, 20);
    assert.equal(body.offset, 0);
    assert.equal(body.has_more, false);
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/transactions returns paginated transactions newest first', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    // Create 3 transactions (oldest to newest)
    await store.createCreditTransaction(user.id, 100, 'topup', 'ref-1');
    await store.createCreditTransaction(user.id, 50, 'topup', 'ref-2');
    await store.createCreditTransaction(user.id, -10, 'api_call', null);

    // Default limit 20, offset 0 - should return all 3, newest first
    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 200);
    const body = response.json<{
      transactions: Array<{ id: string; amount: number; reason: string; reference_id: string | null; created_at: string }>;
      limit: number;
      offset: number;
      has_more: boolean;
    }>()!;
    assert.equal(body.transactions.length, 3);
    assert.equal(body.limit, 20);
    assert.equal(body.offset, 0);
    assert.equal(body.has_more, false);
    // Newest first: api_call (-10), then topup (50), then topup (100)
    const tx0 = body.transactions[0]!;
    const tx1 = body.transactions[1]!;
    const tx2 = body.transactions[2]!;
    assert.equal(tx0.reason, 'api_call');
    assert.equal(tx0.amount, -10);
    assert.equal(tx1.reason, 'topup');
    assert.equal(tx1.amount, 50);
    assert.equal(tx1.reference_id, 'ref-2');
    assert.equal(tx2.reason, 'topup');
    assert.equal(tx2.amount, 100);
    assert.equal(tx2.reference_id, 'ref-1');
    // created_at should be ISO strings
    assert.match(tx0.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/transactions respects limit and offset', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    // Create 5 transactions
    for (let i = 1; i <= 5; i++) {
      await store.createCreditTransaction(user.id, i * 10, 'topup', `ref-${i}`);
    }

    // limit=2, offset=0 - first page
    const page1 = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions?limit=2&offset=0',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(page1.statusCode, 200);
    const body1 = page1.json<{
      transactions: Array<{ id: string; amount: number; reason: string; reference_id: string | null; created_at: string }>;
      limit: number;
      offset: number;
      has_more: boolean;
    }>()!;
    assert.equal(body1.transactions.length, 2);
    assert.equal(body1.limit, 2);
    assert.equal(body1.offset, 0);
    assert.equal(body1.has_more, true);
    // Newest first: ref-5 (50), ref-4 (40)
    const p1tx0 = body1.transactions[0]!;
    const p1tx1 = body1.transactions[1]!;
    assert.equal(p1tx0.reference_id, 'ref-5');
    assert.equal(p1tx1.reference_id, 'ref-4');

    // limit=2, offset=2 - second page
    const page2 = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions?limit=2&offset=2',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(page2.statusCode, 200);
    const body2 = page2.json<{
      transactions: Array<{ id: string; amount: number; reason: string; reference_id: string | null; created_at: string }>;
      limit: number;
      offset: number;
      has_more: boolean;
    }>()!;
    assert.equal(body2.transactions.length, 2);
    assert.equal(body2.limit, 2);
    assert.equal(body2.offset, 2);
    assert.equal(body2.has_more, true);
    // ref-3 (30), ref-2 (20)
    const p2tx0 = body2.transactions[0]!;
    const p2tx1 = body2.transactions[1]!;
    assert.equal(p2tx0.reference_id, 'ref-3');
    assert.equal(p2tx1.reference_id, 'ref-2');

    // limit=2, offset=4 - third page (last item)
    const page3 = await app.inject({
      method: 'GET',
      url: '/v1/billing/transactions?limit=2&offset=4',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(page3.statusCode, 200);
    const body3 = page3.json<{
      transactions: Array<{ id: string; amount: number; reason: string; reference_id: string | null; created_at: string }>;
      limit: number;
      offset: number;
      has_more: boolean;
    }>()!;
    assert.equal(body3.transactions.length, 1);
    assert.equal(body3.limit, 2);
    assert.equal(body3.offset, 4);
    assert.equal(body3.has_more, false);
    // ref-1 (10)
    const p3tx0 = body3.transactions[0]!;
    assert.equal(p3tx0.reference_id, 'ref-1');
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/usage requires a session', async () => {
  const response = await app.inject({ method: 'GET', url: '/v1/usage' });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json<{ error: { code: string } }>().error.code, 'UNAUTHORIZED');
});

test('GET /v1/usage returns 503 when Redis is unavailable', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 503);
    assert.equal(response.json<{ error: { code: string } }>().error.code, 'USAGE_UNAVAILABLE');
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('POST /v1/billing/credits/mock-topup requires a session', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/mock-topup',
    payload: { pack_id: 'pack_10usd' },
  });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json<{ error: { code: string } }>().error.code, 'UNAUTHORIZED');
});

test('POST /v1/billing/credits/mock-topup is disabled by default and matches GET /v1/billing/packs', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });

    const packs = await app.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(packs.statusCode, 200);
    assert.equal(packs.json<{ mock_topup_enabled: boolean }>().mock_topup_enabled, false);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: `${sessionCookieName(config.auth)}=${session.secret}`,
        origin: config.auth.appOrigin,
        [CSRF_HEADER]: csrfProof(session.secret, 'session'),
      },
      payload: { pack_id: 'pack_10usd', reference_id: 'disabled-ref' },
    });

    assert.equal(response.statusCode, 403);
    assert.equal(response.json<{ error: { code: string } }>().error.code, 'MOCK_TOPUP_DISABLED');
    assert.equal(await readBalance(pool, user.id), null);
    assert.deepEqual(await readTransactions(pool, user.id), []);
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('POST /v1/billing/credits/mock-topup persists catalog cents, blocks double-crediting, and distinguishes replay from conflict', async () => {
  const emailA = `console-billing-test-${randomUUID()}@example.com`;
  const emailB = `console-billing-test-${randomUUID()}@example.com`;
  const userA = await store.createUser(emailA, null);
  const userB = await store.createUser(emailB, null);
  const stagingConfig = createTestConfig({
    logEnv: 'staging',
    billing: { mockTopUpEnabled: true },
  });
  const stagingApp = createTestApp(pool, stagingConfig, store);

  try {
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

    const packs = await stagingApp.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(packs.statusCode, 200);
    assert.equal(packs.json<{ mock_topup_enabled: boolean }>().mock_topup_enabled, true);

    const missingCsrf = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: `${sessionCookieName(stagingConfig.auth)}=${sessionA.secret}`,
        origin: stagingConfig.auth.appOrigin,
      },
      payload: { pack_id: 'pack_10usd', reference_id: 'console-ref-1' },
    });
    assert.equal(missingCsrf.statusCode, 403);
    assert.equal(missingCsrf.json<{ error: { code: string } }>().error.code, 'FORBIDDEN');

    const headersA = {
      cookie: `${sessionCookieName(stagingConfig.auth)}=${sessionA.secret}`,
      origin: stagingConfig.auth.appOrigin,
      [CSRF_HEADER]: csrfProof(sessionA.secret, 'session'),
    };
    const purchase = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: headersA,
      payload: { pack_id: 'pack_10usd', reference_id: 'console-ref-1', amount_cents: 1 },
    });
    assert.equal(purchase.statusCode, 200);
    assert.equal(purchase.headers['cache-control'], 'no-store');
    assert.equal(purchase.json<{ new_balance: number }>().new_balance, 10000);

    const replay = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: headersA,
      payload: { pack_id: 'pack_10usd', reference_id: 'console-ref-1' },
    });
    assert.equal(replay.statusCode, 409);
    assert.equal(replay.json<{ error: { code: string } }>().error.code, 'DUPLICATE_TRANSACTION');

    const conflict = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: headersA,
      payload: { pack_id: 'pack_50usd', reference_id: 'console-ref-1' },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(
      conflict.json<{ error: { code: string } }>().error.code,
      'PAYMENT_REFERENCE_CONFLICT'
    );

    const userBPurchase = await stagingApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: `${sessionCookieName(stagingConfig.auth)}=${sessionB.secret}`,
        origin: stagingConfig.auth.appOrigin,
        [CSRF_HEADER]: csrfProof(sessionB.secret, 'session'),
      },
      payload: { pack_id: 'pack_50usd', reference_id: 'console-ref-1' },
    });
    assert.equal(userBPurchase.statusCode, 200);

    assert.equal(await readBalance(pool, userA.id), 10000);
    assert.deepEqual(await readTransactions(pool, userA.id), [
      {
        amount: 10000,
        amountCents: 1000,
        reason: 'mock_topup',
        referenceId: 'console-ref-1',
      },
    ]);

    assert.equal(await readBalance(pool, userB.id), 55000);
    assert.deepEqual(await readTransactions(pool, userB.id), [
      {
        amount: 55000,
        amountCents: 5000,
        reason: 'mock_topup',
        referenceId: 'console-ref-1',
      },
    ]);
  } finally {
    await stagingApp.close();
    await cleanupBillingTestData(pool, emailA);
    await cleanupBillingTestData(pool, emailB);
  }
});

test('live production blocks console mock top-up even when enabled while keeping API top-up available', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  const productionConfig = createTestConfig({
    logEnv: 'production',
    billing: { mockTopUpEnabled: true },
  });
  const productionApp = createTestApp(pool, productionConfig, store);

  try {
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

    const packs = await productionApp.inject({ method: 'GET', url: '/v1/billing/packs' });
    assert.equal(packs.statusCode, 200);
    assert.equal(packs.json<{ mock_topup_enabled: boolean }>().mock_topup_enabled, false);

    const blockedMock = await productionApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/mock-topup',
      headers: {
        cookie: `${sessionCookieName(productionConfig.auth)}=${session.secret}`,
        origin: productionConfig.auth.appOrigin,
        [CSRF_HEADER]: csrfProof(session.secret, 'session'),
      },
      payload: { pack_id: 'pack_10usd', reference_id: 'prod-blocked' },
    });
    assert.equal(blockedMock.statusCode, 403);
    assert.equal(
      blockedMock.json<{ error: { code: string } }>().error.code,
      'MOCK_TOPUP_DISABLED'
    );

    const apiTopUp = await productionApp.inject({
      method: 'POST',
      url: '/v1/billing/credits/topup',
      headers: { authorization: `Bearer ${generated.plaintext}` },
      payload: { pack_id: 'pack_10usd', reference_id: 'prod-api-topup-1' },
    });
    assert.equal(apiTopUp.statusCode, 200);

    assert.equal(await readBalance(pool, user.id), 10000);
    assert.deepEqual(await readTransactions(pool, user.id), [
      {
        amount: 10000,
        amountCents: 1000,
        reason: 'topup',
        referenceId: 'prod-api-topup-1',
      },
    ]);
  } finally {
    await productionApp.close();
    await cleanupBillingTestData(pool, email);
  }
});

const DAY_MS = 24 * 60 * 60 * 1000;

function createFixedClockApp(now: Date) {
  return buildApp({
    config,
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    servicePool: pool,
    serviceStore: store,
    now: () => now,
  });
}

async function insertLedgerRow(
  userId: string,
  amount: number,
  reason: string,
  amountCents: number | null,
  createdAt: Date
): Promise<void> {
  await pool.query(
    `INSERT INTO credit_transactions (user_id, amount, amount_cents, reason, reference_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, amount, amountCents, reason, randomUUID(), createdAt]
  );
}

interface SummaryBody {
  period: string;
  as_of: string;
  credits_used: number;
  money_spent_cents: number;
  has_unpriced_purchases: boolean;
}

test('GET /v1/billing/summary requires a session', async () => {
  const response = await app.inject({ method: 'GET', url: '/v1/billing/summary' });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json<{ error: { code: string } }>().error.code, 'UNAUTHORIZED');
});

test('GET /v1/billing/summary defaults to 30d, returns zeros, and is no-store', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });
    const before = Date.now();

    const response = await app.inject({
      method: 'GET',
      url: '/v1/billing/summary',
      headers: { cookie: `${sessionCookieName(config.auth)}=${session.secret}` },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const body = response.json<SummaryBody>();
    assert.deepEqual(Object.keys(body).sort(), [
      'as_of',
      'credits_used',
      'has_unpriced_purchases',
      'money_spent_cents',
      'period',
    ]);
    assert.equal(body.period, '30d');
    assert.match(body.as_of, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Date.parse(body.as_of) >= before);
    assert.equal(body.credits_used, 0);
    assert.equal(body.money_spent_cents, 0);
    assert.equal(body.has_unpriced_purchases, false);
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/summary rejects invalid periods with the standard 400 error', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });
    const headers = { cookie: `${sessionCookieName(config.auth)}=${session.secret}` };

    for (const query of ['period=7d', 'period=', 'period=YTD', 'period=30d&period=60d']) {
      const response = await app.inject({
        method: 'GET',
        url: `/v1/billing/summary?${query}`,
        headers,
      });

      assert.equal(response.statusCode, 400, query);
      assert.equal(response.json<{ error: { code: string } }>().error.code, 'INVALID_PERIOD', query);
    }
  } finally {
    await cleanupBillingTestData(pool, email);
  }
});

test('GET /v1/billing/summary totals each fixed UTC window and ignores other accounts', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const otherEmail = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  const other = await store.createUser(otherEmail, null);
  const now = new Date();
  const fixedApp = createFixedClockApp(now);
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);
  const days = (count: number) => count * DAY_MS;
  const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });
    const headers = { cookie: `${sessionCookieName(config.auth)}=${session.secret}` };

    // Exactly at the 30d start: included. One millisecond earlier: only 60d and later.
    await insertLedgerRow(user.id, 10000, 'topup', 1000, at(-days(30)));
    await insertLedgerRow(user.id, -7, 'api_call', null, at(-days(30)));
    await insertLedgerRow(user.id, 55000, 'mock_topup', 5000, at(-days(30) - 1));
    await insertLedgerRow(user.id, -20, 'api_call', null, at(-days(30) - 1));
    // Between 60d and 90d.
    await insertLedgerRow(user.id, 115000, 'x402_topup', 10000, at(-days(75)));
    await insertLedgerRow(user.id, -100, 'api_call', null, at(-days(75)));
    // Newest included instant is one millisecond before as_of; as_of itself is excluded.
    await insertLedgerRow(user.id, -3, 'api_call', null, at(-1));
    await insertLedgerRow(user.id, 10000, 'topup', 1000, at(0));
    await insertLedgerRow(user.id, -1000, 'api_call', null, at(0));
    // Starter credits and adjustments add nothing to money.
    await insertLedgerRow(user.id, 500, 'starter_credit', 700, at(-days(1)));
    await insertLedgerRow(user.id, 25, 'adjustment', 300, at(-days(1)));
    // Another account never contributes.
    await insertLedgerRow(other.id, 10000, 'topup', 99999, at(-days(1)));
    await insertLedgerRow(other.id, -9999, 'api_call', null, at(-days(1)));

    const read = async (query: string): Promise<SummaryBody> => {
      const response = await fixedApp.inject({
        method: 'GET',
        url: `/v1/billing/summary${query}`,
        headers,
      });
      assert.equal(response.statusCode, 200, query);
      return response.json<SummaryBody>();
    };

    assert.deepEqual(await read(''), {
      period: '30d',
      as_of: now.toISOString(),
      credits_used: 10,
      money_spent_cents: 1000,
      has_unpriced_purchases: false,
    });
    assert.deepEqual(await read('?period=60d'), {
      period: '60d',
      as_of: now.toISOString(),
      credits_used: 30,
      money_spent_cents: 6000,
      has_unpriced_purchases: false,
    });
    assert.deepEqual(await read('?period=90d'), {
      period: '90d',
      as_of: now.toISOString(),
      credits_used: 130,
      money_spent_cents: 16000,
      has_unpriced_purchases: false,
    });

    const expectedYtd = await pool.query(
      `SELECT
         COALESCE(SUM(-amount) FILTER (WHERE reason = 'api_call'), 0) AS credits_used,
         COALESCE(SUM(amount_cents) FILTER (WHERE reason IN ('topup', 'mock_topup', 'x402_topup')), 0) AS cents
       FROM credit_transactions
       WHERE user_id = $1 AND created_at >= $2 AND created_at < $3`,
      [user.id, yearStart, now]
    );
    const ytd = await read('?period=ytd');
    assert.equal(ytd.period, 'ytd');
    assert.equal(ytd.credits_used, Number(expectedYtd.rows[0].credits_used));
    assert.equal(ytd.money_spent_cents, Number(expectedYtd.rows[0].cents));
  } finally {
    await fixedApp.close();
    await cleanupBillingTestData(pool, email);
    await cleanupBillingTestData(pool, otherEmail);
  }
});

test('GET /v1/billing/summary flags unpriced purchases without adding money', async () => {
  const email = `console-billing-test-${randomUUID()}@example.com`;
  const user = await store.createUser(email, null);
  const now = new Date();
  const fixedApp = createFixedClockApp(now);
  try {
    const session = await new SessionService(store).issue({
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
    });
    const headers = { cookie: `${sessionCookieName(config.auth)}=${session.secret}` };
    await insertLedgerRow(user.id, 10000, 'topup', 1000, new Date(now.getTime() - 1000));
    await insertLedgerRow(user.id, 10000, 'mock_topup', null, new Date(now.getTime() - 2000));
    // Unpriced non-purchase rows do not raise the flag; an old unpriced purchase is outside 30d.
    await insertLedgerRow(user.id, -5, 'api_call', null, new Date(now.getTime() - 3000));
    await insertLedgerRow(user.id, 10000, 'x402_topup', null, new Date(now.getTime() - 45 * DAY_MS));

    const thirtyDays = await fixedApp.inject({ method: 'GET', url: '/v1/billing/summary', headers });
    assert.deepEqual(thirtyDays.json<SummaryBody>(), {
      period: '30d',
      as_of: now.toISOString(),
      credits_used: 5,
      money_spent_cents: 1000,
      has_unpriced_purchases: true,
    });

    await pool.query(`UPDATE credit_transactions SET amount_cents = 1 WHERE user_id = $1 AND reason = 'mock_topup'`, [user.id]);
    const afterPricing = await fixedApp.inject({ method: 'GET', url: '/v1/billing/summary', headers });
    assert.equal(afterPricing.json<SummaryBody>().has_unpriced_purchases, false);
    assert.equal(afterPricing.json<SummaryBody>().money_spent_cents, 1001);
  } finally {
    await fixedApp.close();
    await cleanupBillingTestData(pool, email);
  }
});
