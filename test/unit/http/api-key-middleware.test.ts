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
  apiKeyOverrides: { [key: string]: unknown } = {},
): SqlPool {
  const client: SqlClient = {
    query(sql: string) {
      const query = sql.replace(/\s+/g, ' ');
      if (query.includes('FROM api_keys WHERE key_id')) {
        const overrides: { [key: string]: unknown } = { ...apiKeyOverrides };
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
              created_at: new Date(),
              allowed_ips: null,
              allowed_origins: null,
              restriction_mode: 'none',
              last_used_at: null,
              ...overrides,
            },
          ],
          rowCount: 1,
        });
      }
      if (query.includes('FROM users WHERE id')) {
        return Promise.resolve({
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000002',
              email: 'developer@example.com',
              tier_id: tierId,
              password_hash: 'hash',
              security_version: 0,
              google_link_revision: 0,
              full_name: null,
              avatar_url: null,
              created_at: new Date(),
              updated_at: new Date(),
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

test('API key middleware attaches the user persisted tier', async () => {
  const middleware = createApiKeyMiddleware(fakePool('paid_starter'), logger);
  const { result, error } = await runWithFastify(
    { headers: AUTH_HEADERS },
    async (request, reply) => {
      await middleware(request, reply);
      return request.apiKeyUser?.tier;
    },
  );

  assert.equal(error, undefined);
  assert.equal(result, 'paid_starter');
});

test('last_used_at is updated on first auth (null)', async () => {
  let updateCalled = false;
  let updateArgs: unknown[] = [];

  const middleware = createApiKeyMiddleware(fakePool('free'), logger, {
    lastUsedSpacerMs: 60_000,
    touchApiKeyLastUsed: (id, now, spacer) => {
      updateCalled = true;
      updateArgs = [id, now, spacer];
      return Promise.resolve();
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

test('DB error during last_used_at update is caught and logged, auth succeeds', async () => {
  let errorLogged = false;

  const middleware = createApiKeyMiddleware(fakePool('free'), logger, {
    lastUsedSpacerMs: 60_000,
    touchApiKeyLastUsed: () => Promise.reject(new Error('DB down')),
    now: () => new Date(),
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

  assert.equal(error, undefined);
  assert.equal(errorLogged, true);
  assert.ok(result);
});
