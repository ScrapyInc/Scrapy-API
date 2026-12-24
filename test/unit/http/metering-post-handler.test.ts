import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';

import type { RedisInstance } from '../../../src/db/redis.ts';
import type { Tier } from '../../../src/db/service/types.ts';
import type {
  MeteringDeps,
  MeteringRequestContext,
} from '../../../src/http/metering-middleware.ts';
import { finalizeMetering } from '../../../src/http/metering-post-handler.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

const COUNTER_DATE = new Date('2026-11-07T12:00:00.000Z');

const tier: Tier = {
  id: 'free',
  name: 'Free',
  dailySearchCap: 100,
  monthlySearchCap: null,
  creditPerSearch: 5,
  monthlyPriceCents: 0,
  createdAt: new Date(),
};

function testLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

type TestRedis = RedisInstance & { value: number; commands: string[] };

function createRedis(counterValue: number): TestRedis {
  let value = counterValue;
  const commands: string[] = [];
  const pipeline = {
    decr() {
      commands.push('decr');
      return pipeline;
    },
    async exec() {
      value -= 1;
      return [[null, value] as [null, number]];
    },
  };
  return {
    commands,
    get value() {
      return value;
    },
    pipeline: () => pipeline,
  } as unknown as TestRedis;
}

function createDeps(
  redis: TestRedis,
  connect: () => Promise<unknown>,
): MeteringDeps {
  return {
    servicePool: { connect } as unknown as pg.Pool,
    redis,
    logger: testLogger(),
  };
}

function createRequest(metering: MeteringRequestContext): FastifyRequest {
  return { id: 'req-1', metering } as unknown as FastifyRequest;
}

function createReply(
  statusCode: number,
  initialHeaders: Record<string, string> = {},
): { reply: FastifyReply; headers: Record<string, string> } {
  const headers: Record<string, string> = { ...initialHeaders };
  const reply = {
    statusCode,
    header(name: string, value: string | number) {
      headers[name] = String(value);
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, headers };
}

function meteringContext(
  overrides: Partial<MeteringRequestContext> = {},
): MeteringRequestContext {
  return {
    cost: 3,
    quotaCovered: false,
    tier,
    userId: 'user-1',
    apiKeyId: 'key-1',
    referenceId: 'req-1',
    creditsRemaining: 7,
    tierCapRemaining: 4,
    tierResetAt: '2026-11-08T00:00:00.000Z',
    counterDate: COUNTER_DATE,
    ...overrides,
  };
}

test('successful responses pass the key ID through settlement to the ledger insert', async (t) => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(200);
  const metering = meteringContext();
  const query = t.mock.fn<
    (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>
  >(async (sql) => {
    if (sql.includes('SELECT balance')) return { rows: [{ balance: 10 }] };
    if (sql.includes('UPDATE credit_balances'))
      return { rows: [{ balance: 7 }] };
    return { rows: [] };
  });

  const payload = await finalizeMetering(
    createDeps(redis, async () => ({
      query,
      release() {
        return undefined;
      },
    })),
    createRequest(metering),
    reply,
    'body',
  );

  const inserts = query.mock.calls.filter(({ arguments: [sql] }) =>
    sql.includes('INSERT INTO credit_transactions'),
  );
  assert.deepEqual(
    inserts.map(({ arguments: [, params] }) => params),
    [
      [
        metering.userId,
        -metering.cost,
        metering.referenceId,
        metering.apiKeyId,
      ],
    ],
  );
  assert.equal(payload, 'body');
  assert.equal(redis.value, 10);
  assert.equal(headers['x-credits-remaining'], '7');
});

test('successful quota-covered responses leave credits and counters untouched', async (t) => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(200, {
    'x-credits-remaining': '10',
    'x-tier-cap-remaining': '4',
  });
  const connect = t.mock.fn(async () => {
    throw new Error('Unexpected settlement');
  });
  const payload = await finalizeMetering(
    createDeps(redis, connect),
    createRequest(
      meteringContext({
        cost: 0,
        quotaCovered: true,
        creditsRemaining: 10,
      }),
    ),
    reply,
    'body',
  );

  assert.equal(payload, 'body');
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 10);
  assert.deepEqual(redis.commands, []);
  assert.deepEqual(headers, {
    'x-credits-remaining': '10',
    'x-tier-cap-remaining': '4',
  });
});

test('failed quota-covered responses release the reservation and leave credits uncharged', async (t) => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(503);
  const connect = t.mock.fn(async () => {
    throw new Error('Unexpected settlement');
  });
  const payload = await finalizeMetering(
    createDeps(redis, connect),
    createRequest(
      meteringContext({
        cost: 0,
        quotaCovered: true,
        creditsRemaining: 10,
      }),
    ),
    reply,
    { error: 'unavailable' },
  );

  assert.deepEqual(payload, { error: 'unavailable' });
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 9);
  assert.deepEqual(redis.commands, ['decr']);
  assert.equal(headers['x-credits-remaining'], '10');
  assert.equal(headers['x-tier-cap-remaining'], '5');
});

test('failed over-quota responses restore credits without releasing a counter reservation', async (t) => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(503);
  const connect = t.mock.fn(async () => {
    throw new Error('Unexpected settlement');
  });
  const payload = await finalizeMetering(
    createDeps(redis, connect),
    createRequest(meteringContext({ tierCapRemaining: 0 })),
    reply,
    { error: 'unavailable' },
  );

  assert.deepEqual(payload, { error: 'unavailable' });
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 10);
  assert.deepEqual(redis.commands, []);
  assert.equal(headers['x-credits-remaining'], '10');
  assert.equal(headers['x-tier-cap-remaining'], undefined);
});

test('429 responses leave unlimited tier caps at -1 and do not settle credits', async (t) => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(429);
  const connect = t.mock.fn(async () => {
    throw new Error('Unexpected settlement');
  });

  await finalizeMetering(
    createDeps(redis, connect),
    createRequest(
      meteringContext({
        cost: 0,
        quotaCovered: true,
        creditsRemaining: 10,
        tierCapRemaining: -1,
        tier: { ...tier, dailySearchCap: null },
      }),
    ),
    reply,
    { error: 'rate limited' },
  );

  assert.equal(redis.value, 9);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(headers['x-tier-cap-remaining'], undefined);
});

test('requests without a metering context are left alone', async (t) => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(500);
  const request = { id: 'req-1' } as unknown as FastifyRequest;
  const connect = t.mock.fn(async () => {
    throw new Error('Unexpected settlement');
  });

  const payload = await finalizeMetering(
    createDeps(redis, connect),
    request,
    reply,
    'body',
  );

  assert.equal(payload, 'body');
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 10);
  assert.deepEqual(headers, {});
});
