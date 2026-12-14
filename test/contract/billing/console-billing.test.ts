import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { SessionService } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import {
  cleanupBillingTestData,
  createTestApp,
  createTestConfig,
  createTestServicePool,
  createTestServiceStore,
  readBalance,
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
