import assert from 'node:assert/strict';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { test } from 'node:test';

import { HttpError } from '../../src/http/errors.ts';
import {
  createMeteringMiddleware,
  type MeteringDeps,
} from '../../src/http/metering-middleware.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';

function testLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

function tierRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'free',
    name: 'Free',
    daily_search_cap: null,
    monthly_search_cap: null,
    credit_per_search: 5,
    credit_per_batch_query: 5,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function createServicePool(balance: number, tier = tierRow()): pg.Pool {
  const client = {
    query: async (sql: string) => {
      if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.includes('FROM tiers')) return { rows: [tier] };
      if (sql.includes('FROM credit_balances')) {
        return {
          rows: [{
            user_id: 'user-1',
            balance,
            updated_at: new Date().toISOString(),
          }],
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

interface TestRedis {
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
  const pipeline = {
    get() { push('get'); return pipeline; },
    incr() { push('incr'); return pipeline; },
    decr() { push('decr'); return pipeline; },
    expire() { push('expire'); return pipeline; },
    async exec() {
      const results = pending.map((command) => {
        if (command === 'incr') {
          value += 1;
          return [null, value] as [null, number];
        }
        if (command === 'decr') {
          value -= 1;
          return [null, value] as [null, number];
        }
        return [null, String(value)] as [null, string];
      });
      pending.length = 0;
      return results;
    },
  };
  return {
    commands,
    get value() { return value; },
    pipeline: () => pipeline,
  } as unknown as TestRedis;
}

function createDeps(options: {
  balance?: number;
  counterValue?: number;
  sandboxPaymentsEnabled?: boolean;
  tier?: Record<string, unknown>;
} = {}): MeteringDeps {
  return {
    servicePool: createServicePool(options.balance ?? 0, tierRow(options.tier)),
    redis: createRedis(options.counterValue),
    logger: testLogger(),
    sandboxPaymentsEnabled: options.sandboxPaymentsEnabled,
  };
}

function createRequest(routeUrl = '/v1/search'): FastifyRequest {
  return {
    id: 'req-1',
    url: routeUrl,
    routeOptions: { url: routeUrl },
    apiKeyUser: {
      id: 'user-1',
      email: 'sandbox@example.com',
      tier: 'free',
      apiKeyId: 'key-1',
      keyType: 'test',
    },
  } as unknown as FastifyRequest;
}

function createReply(): { reply: FastifyReply; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const reply = {
    header(name: string, value: string | number) {
      headers[name] = String(value);
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, headers };
}

test('metering advertises mock payments on sandbox insufficient credits', async () => {
  const middleware = createMeteringMiddleware(createDeps({ sandboxPaymentsEnabled: true }));
  const { reply, headers } = createReply();

  await assert.rejects(
    () => middleware(createRequest(), reply),
    (error: unknown) => error instanceof HttpError && error.code === 'INSUFFICIENT_CREDITS',
  );
  assert.equal(headers['x-payment-mode'], 'mock');
  assert.equal(headers['retry-after'], '0');
});

test('metering does not advertise mock payments outside the sandbox', async () => {
  const middleware = createMeteringMiddleware(createDeps({ sandboxPaymentsEnabled: false }));
  const { reply, headers } = createReply();

  await assert.rejects(
    () => middleware(createRequest(), reply),
    (error: unknown) => error instanceof HttpError && error.code === 'INSUFFICIENT_CREDITS',
  );
  assert.equal(headers['x-payment-mode'], undefined);
  assert.equal(headers['retry-after'], '0');
});

test('metering does not advertise mock payments for tier cap denials', async () => {
  const middleware = createMeteringMiddleware(createDeps({
    sandboxPaymentsEnabled: true,
    balance: 100,
    counterValue: 1,
    tier: { daily_search_cap: 0 },
  }));
  const { reply, headers } = createReply();

  await assert.rejects(
    () => middleware(createRequest(), reply),
    (error: unknown) => error instanceof HttpError && error.code === 'TIER_CAP_EXCEEDED',
  );
  assert.equal(headers['x-payment-mode'], undefined);
});

test('tier cap denials return the reserved cap unit', async () => {
  const deps = createDeps({ balance: 100, counterValue: 1, tier: { daily_search_cap: 1 } });
  const { reply, headers } = createReply();

  await assert.rejects(
    () => createMeteringMiddleware(deps)(createRequest(), reply),
    (error: unknown) => error instanceof HttpError && error.code === 'TIER_CAP_EXCEEDED',
  );

  const redis = deps.redis as unknown as TestRedis;
  assert.equal(redis.value, 1);
  assert.deepEqual(redis.commands.filter((command) => command === 'incr' || command === 'decr'), [
    'incr',
    'decr',
  ]);
  assert.equal(headers['x-tier-cap-remaining'], '0');
  assert.equal(headers['x-credits-remaining'], '100');
});

test('insufficient credits return the reserved cap unit', async () => {
  const deps = createDeps({ balance: 0, counterValue: 5, tier: { daily_search_cap: 100 } });
  const { reply, headers } = createReply();

  await assert.rejects(
    () => createMeteringMiddleware(deps)(createRequest(), reply),
    (error: unknown) => error instanceof HttpError && error.code === 'INSUFFICIENT_CREDITS',
  );

  const redis = deps.redis as unknown as TestRedis;
  assert.equal(redis.value, 5);
  assert.equal(headers['x-tier-cap-remaining'], '95');
  assert.equal(headers['x-credits-remaining'], '0');
});

test('admitted requests keep their reservation for the response handler', async () => {
  const deps = createDeps({ balance: 100, counterValue: 0, tier: { daily_search_cap: 100 } });
  const { reply, headers } = createReply();

  await createMeteringMiddleware(deps)(createRequest(), reply);

  const redis = deps.redis as unknown as TestRedis;
  assert.equal(redis.value, 1);
  assert.equal(redis.commands.includes('decr'), false);
  assert.equal(headers['x-tier-cap-remaining'], '99');
});

test('metering skips billing routes entirely', async () => {
  const deps = createDeps({ sandboxPaymentsEnabled: true });
  const middleware = createMeteringMiddleware({
    ...deps,
    servicePool: {
      connect: async () => {
        throw new Error('billing route should not touch the service database');
      },
    } as unknown as pg.Pool,
  });
  const { reply, headers } = createReply();

  await middleware(createRequest('/v1/billing/credits/mock-payment'), reply);
  assert.deepEqual(headers, {});
});
