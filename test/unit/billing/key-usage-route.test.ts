import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../../src/app.ts';
import { generateSessionSecret } from '../../../src/auth/session.ts';
import { sessionCookieName } from '../../../src/auth/session-http.ts';
import type { SqlPool } from '../../../src/db/rows.ts';
import type { ServiceReader } from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { makeSession, makeUser } from '../../contract/auth/fake-store.ts';
import { createTestConfig } from '../../fixtures/config.ts';
import { readError, readJson } from '../../helpers/assert.ts';
import {
  createStubServiceReader,
  createStubServiceStore,
} from '../../helpers/store-stubs.ts';

const NOW = new Date('2026-12-14T15:00:00.000Z');
const URL = '/v1/billing/key-usage';

const KeyUsageResponseSchema = z.object({
  period: z.string(),
  as_of: z.string(),
  keys: z.array(z.unknown()),
});

const unusedPool: SqlPool = {
  query: () => Promise.reject(new Error('Unexpected pool query')),
  connect: () => Promise.reject(new Error('Unexpected pool connect')),
};

function setup(t: TestContext) {
  const config = createTestConfig();
  const user = makeUser();
  const readBillingKeyUsage = t.mock.fn<ServiceReader['readBillingKeyUsage']>(
    () => Promise.resolve([]),
  );
  const store = createStubServiceStore({
    resolveSession: () => Promise.resolve({ user, session: makeSession() }),
    withSnapshot: (read) =>
      read(createStubServiceReader({ readBillingKeyUsage })),
  });
  const app = buildApp({
    config,
    servicePool: unusedPool,
    serviceStore: store,
    now: () => NOW,
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
  });
  t.after(() => app.close());
  const cookie = `${sessionCookieName(config.auth)}=${generateSessionSecret()}`;
  return { app, cookie, readBillingKeyUsage, user };
}

test('key usage defaults to 30d at server time and disables caching', async (t) => {
  const { app, cookie, readBillingKeyUsage, user } = setup(t);
  const response = await app.inject({ url: URL, headers: { cookie } });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(readJson(response, KeyUsageResponseSchema), {
    period: '30d',
    as_of: NOW.toISOString(),
    keys: [],
  });
  assert.deepEqual(
    readBillingKeyUsage.mock.calls.map((call) => call.arguments),
    [[user.id, new Date('2026-11-14T15:00:00.000Z'), NOW]],
  );
});

test('key usage accepts each period and a UTC as_of anchor', async (t) => {
  const { app, cookie, readBillingKeyUsage, user } = setup(t);
  const asOf = '2026-12-10T12:00:00Z';
  const periods = [
    ['30d', '2026-11-10T12:00:00.000Z'],
    ['60d', '2026-10-11T12:00:00.000Z'],
    ['90d', '2026-09-11T12:00:00.000Z'],
    ['ytd', '2026-01-01T00:00:00.000Z'],
  ] as const;

  for (const [period] of periods) {
    const response = await app.inject({
      url: `${URL}?period=${period}&as_of=${asOf}`,
      headers: { cookie },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(readJson(response, KeyUsageResponseSchema), {
      period,
      as_of: '2026-12-10T12:00:00.000Z',
      keys: [],
    });
  }
  assert.deepEqual(
    readBillingKeyUsage.mock.calls.map((call) => call.arguments),
    periods.map(([, start]) => [user.id, new Date(start), new Date(asOf)]),
  );
});

test('key usage rejects invalid window queries before reading usage', async (t) => {
  const { app, cookie, readBillingKeyUsage } = setup(t);

  for (const [query, code] of [
    ['period=7d', 'INVALID_PERIOD'],
    ['period=30d&period=60d', 'INVALID_PERIOD'],
    ['as_of=2026-12-01', 'INVALID_AS_OF'],
    ['as_of=2026-12-14T15:00:00.001Z', 'INVALID_AS_OF'],
  ] as const) {
    const response = await app.inject({
      url: `${URL}?${query}`,
      headers: { cookie },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(readError(response).error.code, code);
  }
  assert.equal(readBillingKeyUsage.mock.callCount(), 0);
});

test('key usage requires a session even when a bearer credential is present', async (t) => {
  const { app, readBillingKeyUsage } = setup(t);

  for (const headers of [{}, { authorization: 'Bearer sk_live_example' }]) {
    const response = await app.inject({ url: URL, headers });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(readError(response).error.code, 'UNAUTHORIZED');
  }
  assert.equal(readBillingKeyUsage.mock.callCount(), 0);
});
