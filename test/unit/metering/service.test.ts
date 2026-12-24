import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RedisInstance } from '../../../src/db/redis.ts';
import type { Tier } from '../../../src/db/service/types.ts';
import {
  calculateCost,
  checkAndIncrementCounters,
  checkCredits,
  getResetAt,
  getTierCapRemaining,
  isCreditSufficient,
  isTierCapExceeded,
} from '../../../src/metering/service.ts';

const NOW = new Date('2026-11-07T12:00:00.000Z');

function createRedis(): RedisInstance {
  const values = new Map<string, string>();
  const pipeline = {
    incr(key: string) {
      commands.push({ cmd: 'incr', key });
      return pipeline;
    },
    get(key: string) {
      commands.push({ cmd: 'get', key });
      return pipeline;
    },
    expire(key: string, seconds: number) {
      void seconds;
      commands.push({ cmd: 'expire', key });
      return pipeline;
    },
    async exec() {
      const results: Array<[null, number | string | null]> = [];
      for (const command of commands) {
        if (command.cmd === 'incr') {
          const next = Number(values.get(command.key) ?? '0') + 1;
          values.set(command.key, String(next));
          results.push([null, next]);
        } else {
          results.push([null, values.get(command.key) ?? null]);
        }
      }
      commands = [];
      return results;
    },
  };
  let commands: Array<{ cmd: string; key: string }> = [];

  return {
    pipeline: () => pipeline,
    async incr(key: string) {
      return Number(values.get(key) ?? '0') + 1;
    },
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async expire() {
      return 1;
    },
    async set(key: string, value: string) {
      values.set(key, value);
      return 'OK';
    },
    quit() {
      return Promise.resolve();
    },
    on() {
      return undefined;
    },
    options: { lazyConnect: true, retryStrategy: () => null },
  } as unknown as RedisInstance;
}

function createTier(overrides: Partial<Tier> = {}): Tier {
  return {
    id: 'free',
    name: 'Free',
    dailySearchCap: 10,
    monthlySearchCap: null,
    creditPerSearch: 2,
    monthlyPriceCents: 0,
    createdAt: new Date(),
    ...overrides,
  };
}

test('calculateCost charges per endpoint', () => {
  const tier = createTier();
  assert.equal(calculateCost('/v1/search', tier), 2);
  assert.equal(calculateCost('/v1/chains', tier), 2);
  assert.equal(calculateCost('/v1/refreshes/:runId', tier), 2);
  assert.equal(calculateCost('/health/live', tier), 0);
});

test('reset boundary and cap remaining respect daily before monthly caps', () => {
  const daily = createTier({ dailySearchCap: 10, monthlySearchCap: 100 });
  assert.equal(
    getResetAt(daily, NOW).toISOString(),
    '2026-11-08T00:00:00.000Z',
  );
  assert.equal(
    getTierCapRemaining({ dailyCount: 3, monthlyCount: 20 }, daily),
    7,
  );

  const monthly = createTier({ dailySearchCap: null, monthlySearchCap: 100 });
  assert.equal(
    getResetAt(monthly, NOW).toISOString(),
    '2026-12-01T00:00:00.000Z',
  );
  assert.equal(
    getTierCapRemaining({ dailyCount: 3, monthlyCount: 20 }, monthly),
    80,
  );

  const unlimited = createTier({
    dailySearchCap: null,
    monthlySearchCap: null,
  });
  assert.equal(
    getTierCapRemaining({ dailyCount: 3, monthlyCount: 20 }, unlimited),
    -1,
  );
});

test('isTierCapExceeded only trips above the cap after an increment', () => {
  const tier = createTier({ dailySearchCap: 2 });
  assert.equal(isTierCapExceeded(1, 0, tier, NOW).exceeded, false);
  assert.equal(isTierCapExceeded(2, 0, tier, NOW).exceeded, false);

  const exceeded = isTierCapExceeded(3, 0, tier, NOW);
  assert.equal(exceeded.exceeded, true);
  assert.equal(exceeded.capType, 'daily');
  assert.ok(exceeded.retryAfterSeconds > 0);
});

test('checkAndIncrementCounters admits up to the cap and rejects the next attempt', async () => {
  const redis = createRedis();
  const tier = createTier({ dailySearchCap: 2 });

  const first = await checkAndIncrementCounters({
    redis,
    userId: 'key1',
    tier,
    now: () => NOW,
  });
  assert.equal(first.allowed, true);
  assert.equal(first.dailyCount, 1);
  assert.equal(first.tierCapRemaining, 1);
  assert.equal(first.tierResetAt, '2026-11-08T00:00:00.000Z');

  const second = await checkAndIncrementCounters({
    redis,
    userId: 'key1',
    tier,
    now: () => NOW,
  });
  assert.equal(second.allowed, true);
  assert.equal(second.dailyCount, 2);
  assert.equal(second.tierCapRemaining, 0);

  const third = await checkAndIncrementCounters({
    redis,
    userId: 'key1',
    tier,
    now: () => NOW,
  });
  assert.equal(third.allowed, false);
  assert.equal(third.errorCode, 'TIER_CAP_EXCEEDED');
  assert.equal(third.tierCapRemaining, 0);
  assert.ok(
    third.retryAfterSeconds !== undefined && third.retryAfterSeconds > 0,
  );
});

test('checkAndIncrementCounters reports -1 cap remaining for unlimited tiers', async () => {
  const redis = createRedis();
  const result = await checkAndIncrementCounters({
    redis,
    userId: 'key1',
    tier: createTier({ dailySearchCap: null, monthlySearchCap: null }),
    now: () => NOW,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.tierCapRemaining, -1);
  assert.deepEqual(
    { dailyCount: result.dailyCount, monthlyCount: result.monthlyCount },
    {
      dailyCount: 0,
      monthlyCount: 0,
    },
  );
});

test('credit checks allow exact balances and report zero remaining on shortfall', () => {
  assert.equal(isCreditSufficient(5, 5), true);
  assert.equal(isCreditSufficient(4, 5), false);
  assert.deepEqual(checkCredits(5, 5), { allowed: true, creditsRemaining: 0 });
  assert.deepEqual(checkCredits(4, 5), {
    allowed: false,
    creditsRemaining: 0,
    errorCode: 'INSUFFICIENT_CREDITS',
  });
});
