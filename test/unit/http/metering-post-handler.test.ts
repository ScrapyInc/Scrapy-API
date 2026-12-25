import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { SqlClient, SqlPool } from '../../../src/db/rows.ts';
import type { Tier } from '../../../src/db/service/types.ts';
import type {
  MeteringDeps,
  MeteringRequestContext,
} from '../../../src/http/metering-middleware.ts';
import { finalizeMetering } from '../../../src/http/metering-post-handler.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import type {
  CounterPipeline,
  MeteringRedis,
} from '../../../src/metering/index.ts';
import { runWithFastify } from '../../helpers/fastify-stub.ts';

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

interface TestRedis extends MeteringRedis {
  value: number;
  commands: string[];
}

function createRedis(counterValue: number): TestRedis {
  let value = counterValue;
  const commands: string[] = [];
  const pipeline: CounterPipeline = {
    get() {
      commands.push('get');
      return pipeline;
    },
    incr() {
      commands.push('incr');
      return pipeline;
    },
    decr() {
      commands.push('decr');
      return pipeline;
    },
    expire() {
      commands.push('expire');
      return pipeline;
    },
    exec() {
      value -= 1;
      const reply: [Error | null, unknown][] = [[null, value]];
      return Promise.resolve(reply);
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
  redis: TestRedis,
  connect: () => Promise<SqlClient>,
): MeteringDeps {
  const servicePool: SqlPool = {
    connect,
    query: () => Promise.resolve({ rows: [], rowCount: 0 }),
  };
  return {
    servicePool,
    redis,
    logger: testLogger(),
  };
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

async function runFinalize(
  deps: MeteringDeps,
  metering: MeteringRequestContext | undefined,
  statusCode: number,
  initialHeaders: { [key: string]: string },
  body: unknown,
) {
  const { result, error, response } = await runWithFastify(
    {},
    (request, reply) => {
      request.metering = metering;
      reply.code(statusCode);
      for (const [name, value] of Object.entries(initialHeaders)) {
        reply.header(name, value);
      }
      return finalizeMetering(deps, request, reply, body);
    },
  );
  assert.equal(error, undefined);
  return { payload: result, headers: response.headers };
}

test('successful responses pass the key ID through settlement to the ledger insert', async (t) => {
  const redis = createRedis(10);
  const metering = meteringContext();
  const query = t.mock.fn<SqlClient['query']>((sql) => {
    if (sql.includes('SELECT balance')) {
      return Promise.resolve({ rows: [{ balance: 10 }], rowCount: 1 });
    }
    if (sql.includes('UPDATE credit_balances')) {
      return Promise.resolve({ rows: [{ balance: 7 }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });

  const { payload, headers } = await runFinalize(
    createDeps(redis, () =>
      Promise.resolve({ query, release: () => undefined }),
    ),
    metering,
    200,
    {},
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
  const connect = t.mock.fn<() => Promise<SqlClient>>(() =>
    Promise.reject(new Error('Unexpected settlement')),
  );
  const { payload, headers } = await runFinalize(
    createDeps(redis, connect),
    meteringContext({ cost: 0, quotaCovered: true, creditsRemaining: 10 }),
    200,
    { 'x-credits-remaining': '10', 'x-tier-cap-remaining': '4' },
    'body',
  );

  assert.equal(payload, 'body');
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 10);
  assert.deepEqual(redis.commands, []);
  assert.equal(headers['x-credits-remaining'], '10');
  assert.equal(headers['x-tier-cap-remaining'], '4');
});

test('503 Database busy releases the quota reservation and keeps retry-after and credits', async (t) => {
  const redis = createRedis(10);
  const connect = t.mock.fn<() => Promise<SqlClient>>(() =>
    Promise.reject(new Error('Unexpected settlement')),
  );
  const busy = { error: { code: 'UNAVAILABLE', message: 'Database busy' } };
  const { payload, headers } = await runFinalize(
    createDeps(redis, connect),
    meteringContext({ cost: 0, quotaCovered: true, creditsRemaining: 10 }),
    503,
    { 'retry-after': '2' },
    busy,
  );

  assert.deepEqual(payload, busy);
  assert.equal(headers['retry-after'], '2');
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 9);
  assert.deepEqual(redis.commands, ['decr']);
  assert.equal(headers['x-credits-remaining'], '10');
  assert.equal(headers['x-tier-cap-remaining'], '5');
});

test('failed over-quota responses restore credits without releasing a counter reservation', async (t) => {
  const redis = createRedis(10);
  const connect = t.mock.fn<() => Promise<SqlClient>>(() =>
    Promise.reject(new Error('Unexpected settlement')),
  );
  const { payload, headers } = await runFinalize(
    createDeps(redis, connect),
    meteringContext({ tierCapRemaining: 0 }),
    503,
    {},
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
  const connect = t.mock.fn<() => Promise<SqlClient>>(() =>
    Promise.reject(new Error('Unexpected settlement')),
  );

  const { headers } = await runFinalize(
    createDeps(redis, connect),
    meteringContext({
      cost: 0,
      quotaCovered: true,
      creditsRemaining: 10,
      tierCapRemaining: -1,
      tier: { ...tier, dailySearchCap: null },
    }),
    429,
    {},
    { error: 'rate limited' },
  );

  assert.equal(redis.value, 9);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(headers['x-tier-cap-remaining'], undefined);
});

test('requests without a metering context are left alone', async (t) => {
  const redis = createRedis(10);
  const connect = t.mock.fn<() => Promise<SqlClient>>(() =>
    Promise.reject(new Error('Unexpected settlement')),
  );

  const { payload, headers } = await runFinalize(
    createDeps(redis, connect),
    undefined,
    500,
    {},
    'body',
  );

  assert.equal(payload, 'body');
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(redis.value, 10);
  assert.equal(headers['x-credits-remaining'], undefined);
  assert.equal(headers['x-tier-cap-remaining'], undefined);
});
