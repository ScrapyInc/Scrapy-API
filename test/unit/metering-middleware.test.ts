import assert from 'node:assert/strict';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { test } from 'node:test';

import type { RedisInstance } from '../../src/db/redis.ts';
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

function createRedis(counterValue = 0): RedisInstance {
  const commands: Array<{ cmd: string; key: string }> = [];
  const pipeline = {
    get(key: string) {
      commands.push({ cmd: 'get', key });
      return pipeline;
    },
    incr(key: string) {
      commands.push({ cmd: 'incr', key });
      return pipeline;
    },
    expire(key: string) {
      commands.push({ cmd: 'expire', key });
      return pipeline;
    },
    async exec() {
      return commands.map(({ cmd }) => [
        null,
        cmd === 'get' ? String(counterValue) : counterValue,
      ] as [null, string | number | null]);
    },
  };
  return {
    pipeline: () => {
      commands.length = 0;
      return pipeline;
    },
  } as unknown as RedisInstance;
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
