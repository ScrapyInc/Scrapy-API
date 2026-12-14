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
