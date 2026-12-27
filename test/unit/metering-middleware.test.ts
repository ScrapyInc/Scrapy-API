import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { SqlPool } from '../../src/db/rows.ts';
import { HttpError } from '../../src/http/errors.ts';
import {
  createMeteringMiddleware,
  type MeteringDeps,
} from '../../src/http/metering-middleware.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type {
  CounterPipeline,
  MeteringRedis,
} from '../../src/metering/index.ts';
import { must } from '../helpers/assert.ts';
import { runWithFastify } from '../helpers/fastify-stub.ts';

function testLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

function tierRow(overrides: { [key: string]: unknown } = {}) {
  return {
    id: 'free',
    name: 'Free',
    daily_search_cap: null,
    monthly_search_cap: null,
    credit_per_search: 5,
    monthly_price_cents: 0,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function createServicePool(balance: number, tier = tierRow()): SqlPool {
  const client = {
    query: (sql: string) => {
      if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (sql.includes('FROM tiers')) {
        return Promise.resolve({ rows: [tier], rowCount: 1 });
      }
      if (sql.includes('FROM credit_balances')) {
        return Promise.resolve({
          rows: [
            {
              user_id: 'user-1',
              // pg returns BIGINT balances as strings.
              balance: String(balance),
              updated_at: new Date().toISOString(),
            },
          ],
          rowCount: 1,
        });
      }
      return Promise.reject(new Error(`Unexpected query: ${sql}`));
    },
    release: () => undefined,
  };
  return {
    query: (sql: string) => client.query(sql),
    connect: () => Promise.resolve(client),
  };
}

interface TestRedis extends MeteringRedis {
  commands: string[];
  value: number;
}

function createRedis(counterValue = 0): TestRedis {
  let value = counterValue;
  const pending: string[] = [];
  const commands: string[] = [];
  const push = (command: string): void => {
    pending.push(command);
    commands.push(command);
  };
  const pipeline: CounterPipeline = {
    get() {
      push('get');
      return pipeline;
    },
    incr() {
      push('incr');
      return pipeline;
    },
    decr() {
      push('decr');
      return pipeline;
    },
    expire() {
      push('expire');
      return pipeline;
    },
    exec() {
      const results = pending.map((command): [Error | null, unknown] => {
        if (command === 'incr') {
          value += 1;
          return [null, value];
        }
        if (command === 'decr') {
          value -= 1;
          return [null, value];
        }
        return [null, String(value)];
      });
      pending.length = 0;
      return Promise.resolve(results);
    },
  };
  return {
    commands,
    get value() {
      return value;
    },
    pipeline: () => pipeline,
  };
}

function createDeps(
  options: {
    balance?: number;
    counterValue?: number;
    sandboxPaymentsEnabled?: boolean;
    tier?: { [key: string]: unknown };
  } = {},
): { deps: MeteringDeps; redis: TestRedis } {
  const redis = createRedis(options.counterValue);
  return {
    redis,
    deps: {
      servicePool: createServicePool(
        options.balance ?? 0,
        tierRow(options.tier),
      ),
      redis,
      logger: testLogger(),
      sandboxPaymentsEnabled: options.sandboxPaymentsEnabled,
    },
  };
}

async function runMetering(deps: MeteringDeps, url = '/v1/search') {
  const outcome = await runWithFastify(
    { url },
    async (request, reply) => {
      request.apiKeyUser = {
        id: 'user-1',
        email: 'sandbox@example.com',
        tier: 'free',
        apiKeyId: 'key-1',
        keyType: 'test',
      };
      await createMeteringMiddleware(deps)(request, reply);
      return {
        metering: request.metering,
      };
    },
    url,
  );
  return {
    error: outcome.error,
    metering: outcome.result?.metering,
    headers: outcome.response.headers,
  };
}

test('quota-covered requests are served free even with zero credits', async () => {
  const { deps, redis } = createDeps({
    balance: 0,
    counterValue: 0,
    tier: { daily_search_cap: 100 },
  });

  const { error, metering, headers } = await runMetering(deps);

  assert.equal(error, undefined);
  assert.equal(redis.value, 1);
  assert.equal(redis.commands.includes('decr'), false);
  assert.equal(headers['x-tier-cap-remaining'], '99');
  assert.equal(headers['x-credits-remaining'], '0');
  const ctx = must(metering, 'expected metering');
  assert.equal(ctx.cost, 0);
  assert.equal(ctx.quotaCovered, true);
  assert.equal(ctx.creditsRemaining, 0);
  assert.equal(ctx.tierCapRemaining, 99);
});

test('unlimited tier quotas serve free with zero credits', async () => {
  const { deps, redis } = createDeps({ balance: 0, counterValue: 0 });

  const { error, metering, headers } = await runMetering(deps);

  assert.equal(error, undefined);
  assert.equal(redis.value, 0);
  assert.deepEqual(redis.commands, []);
  assert.equal(headers['x-tier-cap-remaining'], '-1');
  assert.equal(headers['x-credits-remaining'], '0');
  const ctx = must(metering, 'expected metering');
  assert.equal(ctx.cost, 0);
  assert.equal(ctx.quotaCovered, true);
});

test('over-quota requests with sufficient credits are admitted and charged', async () => {
  const { deps, redis } = createDeps({
    balance: 100,
    counterValue: 1,
    tier: { daily_search_cap: 1 },
  });

  const { error, metering, headers } = await runMetering(deps);

  assert.equal(error, undefined);
  assert.equal(redis.value, 1);
  assert.deepEqual(
    redis.commands.filter(
      (command) => command === 'incr' || command === 'decr',
    ),
    ['incr', 'decr'],
  );
  assert.equal(headers['x-tier-cap-remaining'], '0');
  assert.equal(headers['x-credits-remaining'], '95');
  const ctx = must(metering, 'expected metering');
  assert.equal(ctx.cost, 5);
  assert.equal(ctx.quotaCovered, false);
  assert.equal(ctx.creditsRemaining, 95);
  assert.equal(ctx.tierCapRemaining, 0);
});

test('metering advertises mock payments on sandbox insufficient credits', async () => {
  const { deps, redis } = createDeps({
    sandboxPaymentsEnabled: true,
    balance: 0,
    counterValue: 100,
    tier: { daily_search_cap: 100 },
  });

  const { error, headers } = await runMetering(deps);

  assert.ok(error instanceof HttpError);
  assert.equal(error.code, 'INSUFFICIENT_CREDITS');
  assert.equal(redis.value, 100);
  assert.equal(headers['x-tier-cap-remaining'], '0');
  assert.equal(headers['x-credits-remaining'], '0');
  assert.equal(headers['x-payment-mode'], 'mock');
  assert.equal(headers['retry-after'], '0');
});

test('metering does not advertise mock payments outside the sandbox', async () => {
  const { deps } = createDeps({
    sandboxPaymentsEnabled: false,
    balance: 0,
    counterValue: 100,
    tier: { daily_search_cap: 100 },
  });

  const { error, headers } = await runMetering(deps);

  assert.ok(error instanceof HttpError);
  assert.equal(error.code, 'INSUFFICIENT_CREDITS');
  assert.equal(headers['x-payment-mode'], undefined);
  assert.equal(headers['retry-after'], '0');
});

test('admitted quota-covered requests keep their reservation for the response handler', async () => {
  const { deps, redis } = createDeps({
    balance: 100,
    counterValue: 0,
    tier: { daily_search_cap: 100 },
  });

  const { error, headers } = await runMetering(deps);

  assert.equal(error, undefined);
  assert.equal(redis.value, 1);
  assert.equal(redis.commands.includes('decr'), false);
  assert.equal(headers['x-tier-cap-remaining'], '99');
  assert.equal(headers['x-credits-remaining'], '100');
});

test('metering skips billing routes entirely', async () => {
  const { deps } = createDeps({ sandboxPaymentsEnabled: true });
  const unusedPool: SqlPool = {
    query: () =>
      Promise.reject(
        new Error('billing route should not touch the service database'),
      ),
    connect: () =>
      Promise.reject(
        new Error('billing route should not touch the service database'),
      ),
  };
  const billingPath = '/v1/billing/credits/mock-payment';
  const outcome = await runWithFastify(
    { url: billingPath },
    async (request, reply) => {
      request.apiKeyUser = {
        id: 'user-1',
        email: 'sandbox@example.com',
        tier: 'free',
        apiKeyId: 'key-1',
        keyType: 'test',
      };
      await createMeteringMiddleware({
        ...deps,
        servicePool: unusedPool,
      })(request, reply);
    },
    billingPath,
  );

  assert.equal(outcome.error, undefined);
  assert.equal(outcome.response.headers['x-tier-cap-remaining'], undefined);
  assert.equal(outcome.response.headers['x-credits-remaining'], undefined);
  assert.equal(outcome.response.headers['x-payment-mode'], undefined);
});

test('metering uses preloaded auth context with zero service database queries', async () => {
  const { deps, redis } = createDeps({ counterValue: 0 });
  const unusedPool: SqlPool = {
    query: () =>
      Promise.reject(
        new Error(
          'metering should not query service DB when context is preloaded',
        ),
      ),
    connect: () =>
      Promise.reject(
        new Error(
          'metering should not connect to service DB when context is preloaded',
        ),
      ),
  };

  const outcome = await runWithFastify(
    { url: '/v1/search' },
    async (request, reply) => {
      request.apiKeyUser = {
        id: 'user-1',
        email: 'sandbox@example.com',
        tier: 'free',
        apiKeyId: 'key-1',
        keyType: 'test',
        meteringData: {
          tier: {
            id: 'free',
            name: 'Free',
            dailySearchCap: 100,
            monthlySearchCap: null,
            creditPerSearch: 5,
            monthlyPriceCents: 0,
            createdAt: new Date('2026-12-27T07:00:00.000Z'),
          },
          creditBalance: 250,
        },
      };
      await createMeteringMiddleware({
        ...deps,
        servicePool: unusedPool,
      })(request, reply);
      return request.metering;
    },
    '/v1/search',
  );

  assert.equal(outcome.error, undefined);
  assert.equal(redis.value, 1);
  assert.equal(outcome.response.headers['x-tier-cap-remaining'], '99');
  assert.equal(outcome.response.headers['x-credits-remaining'], '250');
  const ctx = must(outcome.result, 'expected metering');
  assert.equal(ctx.quotaCovered, true);
  assert.equal(ctx.creditsRemaining, 250);
});

test('metering throws 500 when preloaded auth context has no tier', async () => {
  const { deps } = createDeps({ counterValue: 0 });
  const unusedPool: SqlPool = {
    query: () =>
      Promise.reject(
        new Error(
          'metering should not query service DB when tier is already known missing',
        ),
      ),
    connect: () =>
      Promise.reject(
        new Error(
          'metering should not connect to service DB when tier is already known missing',
        ),
      ),
  };

  const outcome = await runWithFastify(
    { url: '/v1/search' },
    async (request, reply) => {
      request.apiKeyUser = {
        id: 'user-1',
        email: 'sandbox@example.com',
        tier: 'missing',
        apiKeyId: 'key-1',
        keyType: 'test',
        meteringData: {
          tier: null,
          creditBalance: 0,
        },
      };
      await createMeteringMiddleware({
        ...deps,
        servicePool: unusedPool,
      })(request, reply);
    },
    '/v1/search',
  );

  assert.ok(outcome.error instanceof HttpError);
  assert.equal(outcome.error.statusCode, 500);
  assert.equal(outcome.error.code, 'INTERNAL_ERROR');
});
