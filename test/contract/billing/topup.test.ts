import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';

import { must, readError, readJson } from '../../helpers/assert.ts';
import {
  cleanupBillingTestData,
  createDeveloper,
  createTestApp,
  createTestConfig,
  createTestServicePool,
  loadEnvFile,
  readBalance,
  readTransactions,
} from './helpers.ts';

const TopUpSchema = z.object({
  developer_id: z.string(),
  previous_balance: z.number(),
  added_credits: z.number(),
  new_balance: z.number(),
  transaction_id: z.string(),
});

const EMAIL_PREFIX = 'billing-test-';
let emailCounter = 0;

let app: FastifyInstance;
let servicePool: pg.Pool;

before(() => {
  loadEnvFile();
  const config = createTestConfig();
  servicePool = createTestServicePool(config);
  app = createTestApp(servicePool, config);
});

after(async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  await app.close();
  await servicePool.end();
});

function uniqueEmail(label: string): string {
  emailCounter += 1;
  return `${EMAIL_PREFIX}${label}-${process.pid}-${emailCounter}@example.com`;
}

async function topUp(apiKey: string, payload: { [key: string]: unknown }) {
  return app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    headers: { authorization: `Bearer ${apiKey}` },
    payload,
  });
}

test('POST /v1/billing/credits/topup adds credits and records a ledger entry', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const developer = await createDeveloper(servicePool, uniqueEmail('success'));

  const response = await topUp(developer.apiKey, { pack_id: 'pack_10usd' });

  assert.equal(response.statusCode, 200);
  const body = readJson(response, TopUpSchema);
  assert.equal(body.developer_id, developer.userId);
  assert.equal(body.previous_balance, 0);
  assert.equal(body.added_credits, 10000);
  assert.equal(body.new_balance, 10000);
  assert.ok(body.transaction_id);
  assert.equal(body.new_balance, body.previous_balance + body.added_credits);

  assert.equal(await readBalance(servicePool, developer.userId), 10000);
  const transactions = await readTransactions(servicePool, developer.userId);
  assert.equal(transactions.length, 1);
  const firstTx = must(transactions[0], 'expected first transaction');
  assert.equal(firstTx.amount, 10000);
  assert.equal(firstTx.amountCents, 1000);
  assert.equal(firstTx.reason, 'topup');
  assert.ok(firstTx.referenceId?.startsWith('pack_10usd:'));
});

test('POST /v1/billing/credits/topup requires an API key', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/billing/credits/topup',
    payload: { pack_id: 'pack_10usd' },
  });

  assert.equal(response.statusCode, 401);
});

test('POST /v1/billing/credits/topup rejects an unknown pack without changing the balance', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const developer = await createDeveloper(servicePool, uniqueEmail('bad-pack'));

  const response = await topUp(developer.apiKey, { pack_id: 'pack_999usd' });

  assert.equal(response.statusCode, 400);
  assert.equal(readError(response).error.code, 'INVALID_PACK');
  assert.equal(await readBalance(servicePool, developer.userId), null);
  assert.deepEqual(await readTransactions(servicePool, developer.userId), []);
});

test('POST /v1/billing/credits/topup rejects credits that do not match the pack', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const developer = await createDeveloper(
    servicePool,
    uniqueEmail('bad-credits'),
  );

  const response = await topUp(developer.apiKey, {
    pack_id: 'pack_10usd',
    credits: 99,
  });

  assert.equal(response.statusCode, 400);
  assert.equal(readError(response).error.code, 'INVALID_CREDITS');
  assert.equal(await readBalance(servicePool, developer.userId), null);
  assert.deepEqual(await readTransactions(servicePool, developer.userId), []);
});

test('POST /v1/billing/credits/topup credits only the API key owner', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const owner = await createDeveloper(servicePool, uniqueEmail('owner'));
  const other = await createDeveloper(servicePool, uniqueEmail('other'));

  const response = await topUp(owner.apiKey, { pack_id: 'pack_10usd' });

  assert.equal(response.statusCode, 200);
  assert.equal(readJson(response, TopUpSchema).developer_id, owner.userId);
  assert.equal(await readBalance(servicePool, owner.userId), 10000);
  assert.equal(await readBalance(servicePool, other.userId), null);
  assert.deepEqual(await readTransactions(servicePool, other.userId), []);
});

test('POST /v1/billing/credits/topup applies a replayed reference only once', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const developer = await createDeveloper(
    servicePool,
    uniqueEmail('idempotent'),
  );
  const payload = { pack_id: 'pack_10usd', reference_id: 'invoice-1001' };

  const first = await topUp(developer.apiKey, payload);
  const second = await topUp(developer.apiKey, payload);

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 409);
  assert.equal(readError(second).error.code, 'DUPLICATE_TRANSACTION');
  assert.equal(await readBalance(servicePool, developer.userId), 10000);
  const transactions = await readTransactions(servicePool, developer.userId);
  assert.equal(transactions.length, 1);
  const firstTx = must(transactions[0], 'expected first transaction');
  assert.equal(firstTx.amount, 10000);
  assert.equal(firstTx.amountCents, 1000);
});

test('POST /v1/billing/credits/topup accumulates repeat purchases', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const developer = await createDeveloper(
    servicePool,
    uniqueEmail('accumulate'),
  );

  const first = await topUp(developer.apiKey, { pack_id: 'pack_10usd' });
  const second = await topUp(developer.apiKey, { pack_id: 'pack_50usd' });

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  const secondBody = readJson(second, TopUpSchema);
  assert.equal(secondBody.previous_balance, 10000);
  assert.equal(secondBody.new_balance, 65000);
  assert.equal(await readBalance(servicePool, developer.userId), 65000);
  const transactions = await readTransactions(servicePool, developer.userId);
  assert.equal(transactions.length, 2);
  const firstTx = must(transactions[0], 'expected first transaction');
  const secondTx = must(transactions[1], 'expected second transaction');
  assert.equal(firstTx.amount, 10000);
  assert.equal(firstTx.amountCents, 1000);
  assert.equal(secondTx.amount, 55000);
  assert.equal(secondTx.amountCents, 5000);
});

test('POST /v1/billing/credits/topup resolves catalog cents server-side and preserves unpriced rows', async () => {
  await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
  const developer = await createDeveloper(
    servicePool,
    uniqueEmail('server-price'),
  );

  // Insert a pre-existing unpriced ledger row.
  await servicePool.query(
    `INSERT INTO credit_transactions (user_id, amount, reason, reference_id)
     VALUES ($1, 500, 'topup', 'legacy-unpriced')`,
    [developer.userId],
  );

  // Even if a client sends an unrecognized amount_cents field, the server writes the catalog price.
  const response = await topUp(developer.apiKey, {
    pack_id: 'pack_100usd',
    amount_cents: 1,
  });

  assert.equal(response.statusCode, 200);
  const transactions = await readTransactions(servicePool, developer.userId);
  assert.equal(transactions.length, 2);
  const firstTx = must(transactions[0], 'expected legacy transaction');
  const secondTx = must(transactions[1], 'expected catalog transaction');
  assert.equal(firstTx.referenceId, 'legacy-unpriced');
  assert.equal(firstTx.amount, 500);
  assert.equal(firstTx.amountCents, null);
  assert.equal(secondTx.amount, 115000);
  assert.equal(secondTx.amountCents, 10000);
});
