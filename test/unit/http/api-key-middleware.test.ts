import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashSecret } from '../../../src/auth/api-keys.ts';
import type { SqlClient, SqlPool } from '../../../src/db/rows.ts';
import { createApiKeyMiddleware } from '../../../src/http/api-key-middleware.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

const PEPPER = 'test-pepper-32-characters-minimum-length';
const SECRET = 'unit-test-secret';
const KEY_ID = 'abcd1234';

process.env.API_KEY_PEPPER = PEPPER;

function fakePool(
  tierId: string,
  rowOverrides: { [key: string]: unknown } = {},
  statements: string[] = [],
): SqlPool {
  const createdAt = new Date('2026-12-27T07:00:00.000Z');
  const client: SqlClient = {
    query(sql: string) {
      statements.push(sql);
      const query = sql.replace(/\s+/g, ' ');
      if (query.includes('FROM api_keys k')) {
        const overrides: { [key: string]: unknown } = { ...rowOverrides };
        if (
          overrides.last_used_at &&
          typeof overrides.last_used_at === 'string'
        ) {
          overrides.last_used_at = new Date(overrides.last_used_at);
        }
        return Promise.resolve({
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              user_id: '00000000-0000-4000-8000-000000000002',
              key_id: KEY_ID,
              key_type: 'live',
              key_last4: SECRET.slice(-4),
              key_hash: hashSecret(SECRET),
              is_active: true,
              revoked_at: null,
              expires_at: null,
              created_at: createdAt,
              label: null,
              description: null,
              allowed_ips: null,
              allowed_origins: null,
              restriction_mode: 'none',
              last_used_at: null,
              user_row_id: '00000000-0000-4000-8000-000000000002',
              user_email: 'developer@example.com',
              user_tier_id: tierId,
              user_password_hash: 'hash',
              user_security_version: 0,
              user_google_link_revision: 0,
              user_full_name: null,
              user_avatar_url: null,
              user_created_at: createdAt,
              user_updated_at: createdAt,
              tier_row_id: tierId,
              tier_name: 'Starter',
              tier_daily_search_cap: 100,
              tier_monthly_search_cap: null,
              tier_credit_per_search: 2,
              tier_monthly_price_cents: 1900,
              tier_created_at: createdAt,
              credit_balance: '42',
              ...overrides,
            },
          ],
          rowCount: 1,
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: () => undefined,
  };
  return {
    connect: () => Promise.resolve(client),
    query: (sql) => client.query(sql),
  };
}

const AUTH_HEADERS = { authorization: `Bearer sk_live_${KEY_ID}_${SECRET}` };

const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

test('API key middleware resolves user, tier, and credit balance in a single SQL query', async () => {
  const statements: string[] = [];
  const middleware = createApiKeyMiddleware(
    fakePool(
      'paid_starter',
      { last_used_at: new Date().toISOString() },
      statements,
    ),
    logger,
  );
  const { result, error } = await runWithFastify(
    { headers: AUTH_HEADERS },
    async (request, reply) => {
      await middleware(request, reply);
      return request.apiKeyUser;
    },
  );

  assert.equal(error, undefined);
  assert.equal(statements.length, 1);
  assert.ok(result);
  assert.equal(result.tier, 'paid_starter');
  assert.ok(result.meteringData);
  assert.ok(result.meteringData.tier);
  assert.equal(result.meteringData.tier.id, 'paid_starter');
  assert.equal(result.meteringData.creditBalance, 42);
});

test('last_used_at is dispatched asynchronously on first auth (null) without blocking auth', async () => {
  let updateCalled = false;
  let updateArgs: unknown[] = [];
  let releaseTouch: (() => void) | undefined;

  const middleware = createApiKeyMiddleware(fakePool('free'), logger, {
    lastUsedSpacerMs: 60_000,
    touchApiKeyLastUsed: (id, now, spacer) => {
      updateCalled = true;
      updateArgs = [id, now, spacer];
      return new Promise<void>((resolve) => {
        releaseTouch = resolve;
      });
    },
  });
  const { error } = await runWithFastify(
    { headers: AUTH_HEADERS },
    (request, reply) => middleware(request, reply),
  );

  assert.equal(error, undefined);
  assert.equal(updateCalled, true);
  assert.equal(updateArgs[0], '00000000-0000-4000-8000-000000000001');
  assert.ok(updateArgs[1] instanceof Date);
  assert.equal(updateArgs[2], 60_000);
  releaseTouch?.();
});

test('concurrent requests for the same stale key coalesce into a single touch', async () => {
  let touchCount = 0;
  const fixedNow = new Date('2026-12-27T08:00:00.000Z');
  const middleware = createApiKeyMiddleware(fakePool('free'), logger, {
    lastUsedSpacerMs: 60_000,
    now: () => fixedNow,
    touchApiKeyLastUsed: () => {
      touchCount += 1;
      return Promise.resolve();
    },
  });

  await Promise.all(
    Array.from({ length: 5 }, () =>
      runWithFastify({ headers: AUTH_HEADERS }, (request, reply) =>
        middleware(request, reply),
      ),
    ),
  );

  assert.equal(touchCount, 1);
});

test('last_used_at is NOT updated when within spacer', async () => {
  let updateCalled = false;
  const past = new Date(Date.now() - 10_000);

  const middleware = createApiKeyMiddleware(
    fakePool('free', { last_used_at: past.toISOString() }),
    logger,
    {
      lastUsedSpacerMs: 60_000,
      touchApiKeyLastUsed: () => {
        updateCalled = true;
        return Promise.resolve();
      },
      now: () => new Date(),
    },
  );
  const { error } = await runWithFastify(
    { headers: AUTH_HEADERS },
    (request, reply) => middleware(request, reply),
  );

  assert.equal(error, undefined);
  assert.equal(updateCalled, false);
});

test('last_used_at IS updated when at/after spacer', async () => {
  let updateCalled = false;
  const past = new Date(Date.now() - 70_000);

  const middleware = createApiKeyMiddleware(
    fakePool('free', { last_used_at: past.toISOString() }),
    logger,
    {
      lastUsedSpacerMs: 60_000,
      touchApiKeyLastUsed: () => {
        updateCalled = true;
        return Promise.resolve();
      },
      now: () => new Date(),
    },
  );
  const { error } = await runWithFastify(
    { headers: AUTH_HEADERS },
    (request, reply) => middleware(request, reply),
  );

  assert.equal(error, undefined);
  assert.equal(updateCalled, true);
});

test('last_used_at IS updated every call when spacerMs === 0', async () => {
  let updateCount = 0;
  const nowFn = () => new Date();

  const middleware = createApiKeyMiddleware(fakePool('free'), logger, {
    lastUsedSpacerMs: 0,
    touchApiKeyLastUsed: () => {
      updateCount++;
      return Promise.resolve();
    },
    now: nowFn,
  });

  for (let i = 0; i < 3; i += 1) {
    const { error } = await runWithFastify(
      { headers: AUTH_HEADERS },
      (request, reply) => middleware(request, reply),
    );
    assert.equal(error, undefined);
  }

  assert.equal(updateCount, 3);
});

test('DB error during last_used_at update is caught and logged, auth succeeds, and retry is allowed', async () => {
  let errorLogged = false;
  let attempts = 0;
  const fixedNow = new Date('2026-12-27T08:00:00.000Z');

  const middleware = createApiKeyMiddleware(fakePool('free'), logger, {
    lastUsedSpacerMs: 60_000,
    touchApiKeyLastUsed: () => {
      attempts += 1;
      return Promise.reject(new Error('DB down'));
    },
    now: () => fixedNow,
  });
  const { result, error } = await runWithFastify(
    { headers: AUTH_HEADERS },
    async (request, reply) => {
      request.log.error = () => {
        errorLogged = true;
      };
      await middleware(request, reply);
      return request.apiKeyUser;
    },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(error, undefined);
  assert.equal(errorLogged, true);
  assert.ok(result);

  await runWithFastify({ headers: AUTH_HEADERS }, async (request, reply) => {
    request.log.error = () => undefined;
    await middleware(request, reply);
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(attempts, 2);
});
