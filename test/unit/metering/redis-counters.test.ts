import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tier } from '../../../src/db/service/types.ts';
import {
  decrementCounters,
  getCounters,
  getDailyCounterKey,
  getDailyTtl,
  getEndOfDay,
  getEndOfMonth,
  getMonthlyCounterKey,
  getMonthlyTtl,
  getNextDailyReset,
  getNextMonthlyReset,
  getSecondsUntilReset,
  incrementCounters,
  type MeteringRedis,
} from '../../../src/metering/redis-counters.ts';

function createRedis(): MeteringRedis & {
  ttls: Map<string, number>;
  getValue(key: string): string | null;
} {
  const values = new Map<string, string>();
  const ttls = new Map<string, number>();
  type Command = {
    cmd: 'incr' | 'decr' | 'get' | 'expire';
    key: string;
    value?: number;
  };
  let commands: Command[] = [];

  const pipeline = {
    incr(key: string) {
      commands.push({ cmd: 'incr', key });
      return pipeline;
    },
    decr(key: string) {
      commands.push({ cmd: 'decr', key });
      return pipeline;
    },
    get(key: string) {
      commands.push({ cmd: 'get', key });
      return pipeline;
    },
    expire(key: string, value: number) {
      commands.push({ cmd: 'expire', key, value });
      return pipeline;
    },
    exec() {
      const results: Array<[Error | null, unknown]> = [];
      for (const command of commands) {
        if (command.cmd === 'incr') {
          const next = Number(values.get(command.key) ?? '0') + 1;
          values.set(command.key, String(next));
          results.push([null, next]);
        } else if (command.cmd === 'decr') {
          const next = Number(values.get(command.key) ?? '0') - 1;
          values.set(command.key, String(next));
          results.push([null, next]);
        } else if (command.cmd === 'get') {
          results.push([null, values.get(command.key) ?? null]);
        } else {
          ttls.set(command.key, command.value ?? 0);
          results.push([null, 1]);
        }
      }
      commands = [];
      return Promise.resolve(results);
    },
  };

  return {
    ttls,
    pipeline: () => pipeline,
    getValue: (key: string) => values.get(key) ?? null,
  };
}

function createTier(overrides: Partial<Tier> = {}): Tier {
  return {
    id: 'free',
    name: 'Free',
    dailySearchCap: 100,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 0,
    createdAt: new Date(),
    ...overrides,
  };
}

const NOW = new Date('2026-11-07T12:00:00.000Z');

test('counter keys use UTC calendar boundaries', () => {
  assert.equal(
    getDailyCounterKey('key1', NOW),
    'metering:daily:user:key1:2026-11-07',
  );
  assert.equal(
    getMonthlyCounterKey('key1', NOW),
    'metering:monthly:user:key1:2026-11',
  );
});

test('reset boundaries and TTLs align to midnight UTC and the first of the month', () => {
  assert.equal(
    getNextDailyReset(NOW).toISOString(),
    '2026-11-08T00:00:00.000Z',
  );
  assert.equal(
    getNextMonthlyReset(NOW).toISOString(),
    '2026-12-01T00:00:00.000Z',
  );
  assert.equal(getDailyTtl(NOW), 12 * 60 * 60);
  assert.equal(
    getMonthlyTtl(NOW),
    Math.ceil((Date.parse('2026-12-01T00:00:00.000Z') - NOW.getTime()) / 1000),
  );
  assert.match(getEndOfDay(NOW), /^2026-11-07T23:59:59/);
  assert.match(getEndOfMonth(NOW), /^2026-11-30T23:59:59/);
});

test('getSecondsUntilReset uses the earliest active cap boundary', () => {
  assert.equal(
    getSecondsUntilReset(createTier({ monthlySearchCap: null }), NOW),
    12 * 60 * 60,
  );
  assert.equal(
    getSecondsUntilReset(
      createTier({ dailySearchCap: null, monthlySearchCap: 1000 }),
      NOW,
    ),
    Math.ceil((Date.parse('2026-12-01T00:00:00.000Z') - NOW.getTime()) / 1000),
  );
  assert.equal(
    getSecondsUntilReset(
      createTier({ dailySearchCap: null, monthlySearchCap: null }),
      NOW,
    ),
    1,
  );
});

test('incrementCounters increments only active windows and sets their TTLs', async () => {
  const dailyRedis = createRedis();
  await incrementCounters(
    dailyRedis,
    'key1',
    createTier({ monthlySearchCap: null }),
    NOW,
  );
  assert.equal(dailyRedis.getValue('metering:daily:user:key1:2026-11-07'), '1');
  assert.equal(
    dailyRedis.ttls.get('metering:daily:user:key1:2026-11-07'),
    12 * 60 * 60,
  );

  const monthlyRedis = createRedis();
  await incrementCounters(
    monthlyRedis,
    'key1',
    createTier({ dailySearchCap: null, monthlySearchCap: 10 }),
    NOW,
  );
  assert.equal(
    monthlyRedis.getValue('metering:monthly:user:key1:2026-11'),
    '1',
  );
  assert.ok(monthlyRedis.ttls.has('metering:monthly:user:key1:2026-11'));
});

test('incrementCounters skips the daily expire reply when both daily and monthly caps are active', async () => {
  const redis = createRedis();
  const tier = createTier({ dailySearchCap: 10, monthlySearchCap: 20 });

  assert.deepEqual(await incrementCounters(redis, 'key1', tier, NOW), {
    dailyCount: 1,
    monthlyCount: 1,
  });
  assert.deepEqual(await incrementCounters(redis, 'key1', tier, NOW), {
    dailyCount: 2,
    monthlyCount: 2,
  });
  assert.deepEqual(
    await incrementCounters(
      redis,
      'key1',
      tier,
      new Date('2026-11-08T12:00:00.000Z'),
    ),
    {
      dailyCount: 1,
      monthlyCount: 3,
    },
  );
});

test('decrementCounters releases the active windows that were reserved', async () => {
  const redis = createRedis();
  const tier = createTier({ monthlySearchCap: 10 });
  await incrementCounters(redis, 'key1', tier, NOW);
  await incrementCounters(redis, 'key1', tier, NOW);

  assert.deepEqual(await decrementCounters(redis, 'key1', tier, NOW), {
    dailyCount: 1,
    monthlyCount: 1,
  });
  assert.equal(redis.getValue('metering:daily:user:key1:2026-11-07'), '1');
  assert.equal(redis.getValue('metering:monthly:user:key1:2026-11'), '1');

  const monthlyOnly = createRedis();
  const monthlyTier = createTier({
    dailySearchCap: null,
    monthlySearchCap: 10,
  });
  await incrementCounters(monthlyOnly, 'key2', monthlyTier, NOW);
  await decrementCounters(monthlyOnly, 'key2', monthlyTier, NOW);
  assert.equal(monthlyOnly.getValue('metering:monthly:user:key2:2026-11'), '0');
});

test('decrementCounters leaves unlimited windows untouched', async () => {
  const redis = createRedis();
  const tier = createTier({ dailySearchCap: null, monthlySearchCap: null });
  assert.deepEqual(await decrementCounters(redis, 'key1', tier, NOW), {
    dailyCount: 0,
    monthlyCount: 0,
  });
});

test('getCounters reads the current window values without incrementing', async () => {
  const redis = createRedis();
  const tier = createTier({ monthlySearchCap: 10 });
  await incrementCounters(redis, 'key1', tier, NOW);
  await incrementCounters(redis, 'key1', tier, NOW);

  assert.deepEqual(await getCounters(redis, 'key1', tier, NOW), {
    dailyCount: 2,
    monthlyCount: 2,
  });
  assert.deepEqual(await getCounters(redis, 'key1', tier, NOW), {
    dailyCount: 2,
    monthlyCount: 2,
  });
});
