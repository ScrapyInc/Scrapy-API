import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { z } from 'zod';

import { SessionService } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import type { ApiKey, User } from '../../../src/db/service/types.ts';
import { must, readJson, readJsonObject } from '../../helpers/assert.ts';
import {
  cleanupBillingTestData,
  createTestApp,
  createTestConfig,
  createTestServicePool,
  createTestServiceStore,
} from './helpers.ts';

const KeyUsageSummarySchema = z.object({
  period: z.string(),
  as_of: z.string(),
  keys: z.array(
    z.object({
      id: z.string(),
      calls_count: z.number(),
      credits_used: z.number(),
    }),
  ),
});

const config = createTestConfig();
const pool = createTestServicePool(config);
const store = createTestServiceStore(pool);
const app = createTestApp(pool, config, store);
const emailPrefix = `key-usage-test-${randomUUID()}-`;
const asOf = '2026-04-01T12:00:00.000Z';
const start = '2026-03-02T12:00:00.000Z';
const recent = '2026-03-31T12:00:00.000Z';
const lastUsed = '2026-04-01T10:00:00.000Z';
const revokedAt = '2026-03-03T10:00:00.000Z';
const usageUrl = '/v1/billing/key-usage';

let ownerCookie: string;
let otherCookie: string;
let liveKey: ApiKey;
let revokedKey: ApiKey;
let expiredKey: ApiKey;
let otherKey: ApiKey;
let recentTransactionId: string;

async function sessionCookie(user: User): Promise<string> {
  const session = await new SessionService(store).issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  return `${sessionCookieName(config.auth)}=${session.secret}`;
}

async function createKey(
  user: User,
  type: ApiKey['keyType'],
  label: string | null,
  expiresAt: Date | null = null,
): Promise<ApiKey> {
  return store.createApiKey(
    user.id,
    randomUUID().replaceAll('-', '').slice(0, 8),
    type,
    'abcd',
    'unused-hash',
    expiresAt,
    { label, description: 'private metadata' },
  );
}

before(async () => {
  const owner = await store.createUser(`${emailPrefix}owner@example.com`, null);
  const other = await store.createUser(`${emailPrefix}other@example.com`, null);
  ownerCookie = await sessionCookie(owner);
  otherCookie = await sessionCookie(other);
  liveKey = await createKey(owner, 'live', 'Production scraper');
  revokedKey = await createKey(owner, 'live', 'Old key');
  expiredKey = await createKey(
    owner,
    'test',
    null,
    new Date('2026-03-15T12:00:00.000Z'),
  );
  otherKey = await createKey(other, 'live', 'Other account');

  await pool.query(
    `UPDATE api_keys SET created_at = '2026-01-15T12:00:00Z', last_used_at = $2 WHERE id = $1`,
    [liveKey.id, lastUsed],
  );
  await pool.query(
    `UPDATE api_keys SET created_at = '2026-01-01T12:00:00Z', is_active = false, revoked_at = $2
     WHERE id = $1`,
    [revokedKey.id, revokedAt],
  );
  await pool.query(
    `UPDATE api_keys SET created_at = '2026-02-01T12:00:00Z' WHERE id = $1`,
    [expiredKey.id],
  );

  await store.updateCreditBalance(owner.id, 20);
  await store.deductCreditsWithLedger(owner.id, 5, 'recent', liveKey.id);
  const { rows } = await pool.query<{ id: string }>(
    `UPDATE credit_transactions SET created_at = $2
     WHERE user_id = $1 AND reference_id = 'recent' RETURNING id`,
    [owner.id, recent],
  );
  recentTransactionId = must(rows[0], 'expected recent transaction').id;

  await pool.query(
    `INSERT INTO credit_transactions (user_id, api_key_id, amount, reason, created_at, reference_id)
     VALUES
       ($1, $2, -2, 'api_call', $3, 'at-start'),
       ($1, $2, -7, 'api_call', $4, 'at-end'),
       ($1, $2, -11, 'api_call', '2026-02-20T12:00:00Z', 'older'),
       ($1, $5, -3, 'api_call', $3, 'revoked'),
       ($1, NULL, -200, 'api_call', $3, $6),
       ($1, $2, 100, 'topup', $3, 'topup-with-key'),
       ($7, $8, -17, 'api_call', $3, 'other-key'),
       ($7, $2, -50, 'api_call', $3, 'other-user-same-key')`,
    [
      owner.id,
      liveKey.id,
      start,
      asOf,
      revokedKey.id,
      expiredKey.keyId,
      other.id,
      otherKey.id,
    ],
  );
});

after(async () => {
  try {
    await cleanupBillingTestData(pool, emailPrefix);
  } finally {
    await app.close();
    await pool.end();
  }
});

test('key usage includes zero-call, expired and revoked keys and scopes usage to the session owner', async () => {
  const response = await app.inject({
    url: `${usageUrl}?as_of=${asOf}`,
    headers: { cookie: ownerCookie },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(readJsonObject(response), {
    period: '30d',
    as_of: asOf,
    keys: [
      {
        id: expiredKey.id,
        key_id: expiredKey.keyId,
        label: null,
        key_type: 'test',
        is_active: true,
        revoked_at: null,
        created_at: '2026-02-01T12:00:00.000Z',
        last_used_at: null,
        calls_count: 0,
        credits_used: 0,
      },
      {
        id: liveKey.id,
        key_id: liveKey.keyId,
        label: 'Production scraper',
        key_type: 'live',
        is_active: true,
        revoked_at: null,
        created_at: '2026-01-15T12:00:00.000Z',
        last_used_at: lastUsed,
        calls_count: 2,
        credits_used: 7,
      },
      {
        id: revokedKey.id,
        key_id: revokedKey.keyId,
        label: 'Old key',
        key_type: 'live',
        is_active: false,
        revoked_at: revokedAt,
        created_at: '2026-01-01T12:00:00.000Z',
        last_used_at: null,
        calls_count: 1,
        credits_used: 3,
      },
    ],
  });

  const otherResponse = await app.inject({
    url: `${usageUrl}?as_of=${asOf}`,
    headers: { cookie: otherCookie },
  });
  assert.equal(otherResponse.statusCode, 200);
  assert.deepEqual(
    readJson(otherResponse, KeyUsageSummarySchema).keys.map(
      ({ id, calls_count, credits_used }) => [id, calls_count, credits_used],
    ),
    [[otherKey.id, 1, 17]],
  );
});

test('key usage applies period and as_of with inclusive start and exclusive end', async () => {
  for (const [period, anchor, calls, credits] of [
    ['30d', asOf, 2, 7],
    ['60d', asOf, 3, 18],
    ['30d', '2026-04-02T12:00:00.000Z', 2, 12],
  ] as const) {
    const response = await app.inject({
      url: `${usageUrl}?period=${period}&as_of=${anchor}`,
      headers: { cookie: ownerCookie },
    });
    assert.equal(response.statusCode, 200);
    const body = readJson(response, KeyUsageSummarySchema);
    assert.equal(body.period, period);
    assert.equal(body.as_of, anchor);
    const liveUsage = must(
      body.keys.find((key) => key.id === liveKey.id),
      'expected live key usage',
    );
    assert.equal(liveUsage.calls_count, calls);
    assert.equal(liveUsage.credits_used, credits);
  }
});

test('transaction history retains its response shape for attributed deductions', async () => {
  const response = await app.inject({
    url: `/v1/billing/transactions?limit=1&as_of=${asOf}`,
    headers: { cookie: ownerCookie },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(readJsonObject(response), {
    period: '30d',
    as_of: asOf,
    transactions: [
      {
        id: recentTransactionId,
        amount: -5,
        amount_cents: null,
        reason: 'api_call',
        reference_id: 'recent',
        created_at: recent,
      },
    ],
    limit: 1,
    offset: 0,
    total: 5,
    has_more: true,
  });
});
