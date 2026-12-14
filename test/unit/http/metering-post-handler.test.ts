import assert from 'node:assert/strict';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { test } from 'node:test';

import type { RedisInstance } from '../../../src/db/redis.ts';
import type { Tier } from '../../../src/db/service/types.ts';
import type { MeteringDeps, MeteringRequestContext } from '../../../src/http/metering-middleware.ts';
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
  creditPerBatchQuery: 5,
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
    get value() { return value; },
    pipeline: () => pipeline,
  } as unknown as TestRedis;
}

function createDeps(redis: TestRedis): MeteringDeps {
  return {
    servicePool: {
      connect: async () => {
        throw new Error('a failed request must never settle credits');
      },
    } as unknown as pg.Pool,
    redis,
    logger: testLogger(),
  };
}

function createRequest(metering: MeteringRequestContext): FastifyRequest {
  return { id: 'req-1', metering } as unknown as FastifyRequest;
}

function createReply(statusCode: number): { reply: FastifyReply; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const reply = {
    statusCode,
    header(name: string, value: string | number) {
      headers[name] = String(value);
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, headers };
}

function meteringContext(overrides: Partial<MeteringRequestContext> = {}): MeteringRequestContext {
  return {
    cost: 3,
    queryCount: 1,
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

test('failed responses release the reservation and leave credits uncharged', async () => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(503);

  const payload = await finalizeMetering(
    createDeps(redis),
    createRequest(meteringContext()),
    reply,
    { error: 'unavailable' },
  );

  assert.deepEqual(payload, { error: 'unavailable' });
  assert.equal(redis.value, 9);
  assert.deepEqual(redis.commands, ['decr']);
  assert.equal(headers['x-credits-remaining'], '10');
  assert.equal(headers['x-tier-cap-remaining'], '5');
});

test('failed responses leave unlimited tier caps at -1', async () => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(429);

  await finalizeMetering(
    createDeps(redis),
    createRequest(meteringContext({ tierCapRemaining: -1, tier: { ...tier, dailySearchCap: null } })),
    reply,
    { error: 'rate limited' },
  );

  assert.equal(redis.value, 9);
  assert.equal(headers['x-tier-cap-remaining'], undefined);
});

test('requests without a metering context are left alone', async () => {
  const redis = createRedis(10);
  const { reply, headers } = createReply(500);
  const request = { id: 'req-1' } as unknown as FastifyRequest;

  const payload = await finalizeMetering(createDeps(redis), request, reply, 'body');

  assert.equal(payload, 'body');
  assert.equal(redis.value, 10);
  assert.deepEqual(headers, {});
});
